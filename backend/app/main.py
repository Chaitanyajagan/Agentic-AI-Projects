import hashlib
import json
import os
import secrets
from contextlib import asynccontextmanager
from datetime import datetime, timedelta, timezone
from pathlib import Path

import httpx
from dotenv import load_dotenv
from fastapi import Depends, FastAPI, Header, HTTPException
from fastapi.middleware.cors import CORSMiddleware
from pydantic import BaseModel, Field
from starlette.responses import StreamingResponse

load_dotenv(Path(__file__).resolve().parents[1] / ".env")

from .agents import answer_question, configured_gemini_model, stream_question
from .auth_utils import verify_password
from .database import connect, get_table_counts, initialize_database


@asynccontextmanager
async def lifespan(_: FastAPI):
    initialize_database()
    yield


app = FastAPI(
    title="Retail Support Chatbot",
    description="Seven-node LangGraph support assistant with SQLite demo data and optional Gemini inference.",
    version="1.0.0",
    lifespan=lifespan,
)

app.add_middleware(
    CORSMiddleware,
    allow_origins=os.getenv(
        "CORS_ORIGINS", "http://localhost:5173,http://127.0.0.1:5173"
    ).split(","),
    allow_credentials=True,
    allow_methods=["*"],
    allow_headers=["*"],
)


class LoginRequest(BaseModel):
    email: str = Field(min_length=3, max_length=254)
    password: str = Field(min_length=1, max_length=128)


class ChatRequest(BaseModel):
    message: str = Field(min_length=1, max_length=2000)


def _token_digest(token: str) -> str:
    return hashlib.sha256(token.encode("utf-8")).hexdigest()


def _current_user(authorization: str | None = Header(default=None)) -> dict:
    if not authorization or not authorization.startswith("Bearer "):
        raise HTTPException(status_code=401, detail="Sign in to continue.")
    token = authorization.removeprefix("Bearer ").strip()
    if not token:
        raise HTTPException(status_code=401, detail="Sign in to continue.")

    now = datetime.now(timezone.utc).isoformat()
    with connect() as connection:
        row = connection.execute(
            """
            SELECT users.id, users.email, users.customer_id, users.role
            FROM auth_tokens
            JOIN users ON users.id = auth_tokens.user_id
            WHERE auth_tokens.token_hash = ? AND auth_tokens.expires_at > ?
            """,
            (_token_digest(token), now),
        ).fetchone()
    if row is None:
        raise HTTPException(status_code=401, detail="Session expired. Please sign in again.")
    return dict(row)


@app.get("/health")
def health() -> dict:
    return {
        "status": "ok",
        "llm_mode": "gemini" if os.getenv("GEMINI_API_KEY") else "local-demo",
        "gemini_model": configured_gemini_model(),
        "data": get_table_counts(),
    }


@app.post("/auth/login")
def login(request: LoginRequest) -> dict:
    with connect() as connection:
        user = connection.execute(
            "SELECT id, email, password_hash, customer_id, role FROM users WHERE email = ?",
            (request.email.strip().lower(),),
        ).fetchone()
    if user is None or not verify_password(request.password, user["password_hash"]):
        raise HTTPException(status_code=401, detail="Email or password is incorrect.")

    token = secrets.token_urlsafe(32)
    expires_at = (datetime.now(timezone.utc) + timedelta(hours=12)).isoformat()
    with connect() as connection:
        connection.execute(
            "INSERT INTO auth_tokens (token_hash, user_id, expires_at) VALUES (?, ?, ?)",
            (_token_digest(token), user["id"], expires_at),
        )
    return {
        "access_token": token,
        "token_type": "bearer",
        "expires_at": expires_at,
        "user": {"email": user["email"], "role": user["role"]},
    }


@app.get("/auth/me")
def me(user: dict = Depends(_current_user)) -> dict:
    return {"email": user["email"], "role": user["role"]}


@app.post("/chat")
def chat(request: ChatRequest, user: dict = Depends(_current_user)) -> dict:
    question = request.message.strip()
    if not question:
        raise HTTPException(status_code=422, detail="Message must not be blank.")
    try:
        result = answer_question(user["customer_id"], question)
    except (httpx.HTTPError, KeyError, IndexError, RuntimeError) as error:
        raise HTTPException(
            status_code=502,
            detail=f"Chat response could not be generated: {error}",
        ) from error

    created_at = datetime.now(timezone.utc).isoformat()
    with connect() as connection:
        connection.execute(
            """
            INSERT INTO chat_messages (user_id, question, answer, intent, created_at)
            VALUES (?, ?, ?, ?, ?)
            """,
            (user["id"], question, result["answer"], result["intent"], created_at),
        )
    return {"question": question, **result, "created_at": created_at}


@app.post("/chat/stream")
def chat_stream(request: ChatRequest, user: dict = Depends(_current_user)):
    question = request.message.strip()
    if not question:
        raise HTTPException(status_code=422, detail="Message must not be blank.")

    def events():
        try:
            final_result = None
            for event in stream_question(user["customer_id"], question):
                if event["type"] == "answer":
                    final_result = event
                yield f"data: {json.dumps(event)}\n\n"
            if final_result is not None:
                with connect() as connection:
                    connection.execute(
                        """
                        INSERT INTO chat_messages (user_id, question, answer, intent, created_at)
                        VALUES (?, ?, ?, ?, ?)
                        """,
                        (
                            user["id"],
                            question,
                            final_result["answer"],
                            final_result["intent"],
                            datetime.now(timezone.utc).isoformat(),
                        ),
                    )
        except (httpx.HTTPError, KeyError, IndexError, RuntimeError) as error:
            yield f"data: {json.dumps({'type': 'error', 'detail': str(error)})}\n\n"

    return StreamingResponse(
        events(),
        media_type="text/event-stream",
        headers={"Cache-Control": "no-cache", "X-Accel-Buffering": "no"},
    )


@app.get("/chat/history")
def chat_history(user: dict = Depends(_current_user)) -> dict:
    with connect() as connection:
        rows = connection.execute(
            """
            SELECT question, answer, intent, created_at
            FROM chat_messages WHERE user_id = ? ORDER BY id DESC LIMIT 50
            """,
            (user["id"],),
        ).fetchall()
    return {"messages": [dict(row) for row in reversed(rows)]}
