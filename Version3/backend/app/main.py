import hashlib
import json
import os
import secrets
from contextlib import asynccontextmanager
from datetime import datetime, timedelta, timezone
from pathlib import Path
from uuid import uuid4

import httpx
from dotenv import load_dotenv
from fastapi import Depends, FastAPI, Header, HTTPException
from fastapi.middleware.cors import CORSMiddleware
from pydantic import BaseModel, Field
from starlette.responses import StreamingResponse

load_dotenv(Path(__file__).resolve().parents[1] / ".env")

from .agents import AGENT_MODULES
from .graph import answer_question, answer_with_agent, configured_gemini_model, stream_question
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
    session_id: str | None = None


class AgentRequest(BaseModel):
    question: str = Field(min_length=1, max_length=2000)


class CreateSessionRequest(BaseModel):
    title: str = Field(default="New conversation", min_length=1, max_length=80)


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


def _require_owned_session(user: dict, session_id: str) -> dict:
    with connect() as connection:
        row = connection.execute(
            """
            SELECT session_id, title, created_at, updated_at
            FROM chat_sessions WHERE session_id = ? AND user_id = ?
            """,
            (session_id, user["id"]),
        ).fetchone()
    if row is None:
        raise HTTPException(status_code=404, detail="Conversation not found.")
    return dict(row)


def _resolve_session(user: dict, session_id: str | None, question: str) -> str:
    if session_id:
        _require_owned_session(user, session_id)
        return session_id

    now = datetime.now(timezone.utc).isoformat()
    title = question.strip()[:77].rstrip()
    if len(question.strip()) > 77:
        title += "..."
    session_id = str(uuid4())
    with connect() as connection:
        connection.execute(
            """
            INSERT INTO chat_sessions (session_id, user_id, title, created_at, updated_at)
            VALUES (?, ?, ?, ?, ?)
            """,
            (session_id, user["id"], title or "New conversation", now, now),
        )
    return session_id


def _save_message(
    user_id: int,
    session_id: str,
    question: str,
    answer: str,
    intent: str,
) -> None:
    now = datetime.now(timezone.utc).isoformat()
    with connect() as connection:
        connection.execute(
            """
            INSERT INTO chat_messages (user_id, session_id, question, answer, intent, created_at)
            VALUES (?, ?, ?, ?, ?, ?)
            """,
            (user_id, session_id, question, answer, intent, now),
        )
        connection.execute(
            """
            UPDATE chat_sessions
            SET updated_at = ?,
                title = CASE
                    WHEN title = 'New conversation' THEN substr(?, 1, 80)
                    ELSE title
                END
            WHERE session_id = ? AND user_id = ?
            """,
            (now, question, session_id, user_id),
        )


def _run_independent_agent(agent_name: str, request: AgentRequest, user: dict) -> dict:
    question = request.question.strip()
    if not question:
        raise HTTPException(status_code=422, detail="Question must not be blank.")
    try:
        return answer_with_agent(agent_name, user["customer_id"], question)
    except (httpx.HTTPError, KeyError, IndexError, RuntimeError) as error:
        raise HTTPException(
            status_code=502,
            detail=f"{agent_name} could not generate a response: {error}",
        ) from error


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
    session_id = _resolve_session(user, request.session_id, question)
    try:
        result = answer_question(user["customer_id"], question, session_id)
    except (httpx.HTTPError, KeyError, IndexError, RuntimeError) as error:
        raise HTTPException(
            status_code=502,
            detail=f"Chat response could not be generated: {error}",
        ) from error

    _save_message(
        user["id"],
        session_id,
        question,
        result["answer"],
        result["intent"],
    )
    return {
        "question": question,
        **result,
        "session_id": session_id,
        "created_at": datetime.now(timezone.utc).isoformat(),
    }


@app.post("/chat/stream")
def chat_stream(request: ChatRequest, user: dict = Depends(_current_user)):
    question = request.message.strip()
    if not question:
        raise HTTPException(status_code=422, detail="Message must not be blank.")
    session_id = _resolve_session(user, request.session_id, question)

    def events():
        try:
            for event in stream_question(user["customer_id"], question, session_id):
                if event["type"] == "answer":
                    _save_message(
                        user["id"],
                        session_id,
                        question,
                        event["answer"],
                        event["intent"],
                    )
                yield f"data: {json.dumps(event)}\n\n"
        except (httpx.HTTPError, KeyError, IndexError, RuntimeError) as error:
            yield f"data: {json.dumps({'type': 'error', 'detail': str(error)})}\n\n"

    return StreamingResponse(
        events(),
        media_type="text/event-stream",
        headers={"Cache-Control": "no-cache", "X-Accel-Buffering": "no"},
    )


@app.get("/agents")
def list_agents(user: dict = Depends(_current_user)) -> dict:
    del user
    labels = {
        "order": "Order specialist",
        "product": "Product specialist",
        "returns": "Returns specialist",
        "loyalty": "Loyalty specialist",
        "policy": "Store policy specialist (RAG)",
    }
    return {
        "agents": [
            {"id": agent_name, "name": label, "endpoint": f"/agents/{agent_name}"}
            for agent_name, label in labels.items()
            if agent_name in AGENT_MODULES
        ]
    }


@app.post("/agents/order")
def order_agent(request: AgentRequest, user: dict = Depends(_current_user)) -> dict:
    return _run_independent_agent("order", request, user)


@app.post("/agents/product")
def product_agent(request: AgentRequest, user: dict = Depends(_current_user)) -> dict:
    return _run_independent_agent("product", request, user)


@app.post("/agents/returns")
def returns_agent(request: AgentRequest, user: dict = Depends(_current_user)) -> dict:
    return _run_independent_agent("returns", request, user)


@app.post("/agents/loyalty")
def loyalty_agent(request: AgentRequest, user: dict = Depends(_current_user)) -> dict:
    return _run_independent_agent("loyalty", request, user)


@app.post("/agents/policy")
def policy_agent(request: AgentRequest, user: dict = Depends(_current_user)) -> dict:
    return _run_independent_agent("policy", request, user)


@app.get("/chat/sessions")
def list_sessions(user: dict = Depends(_current_user)) -> dict:
    with connect() as connection:
        rows = connection.execute(
            """
            SELECT session_id, title, created_at, updated_at
            FROM chat_sessions WHERE user_id = ? ORDER BY updated_at DESC
            """,
            (user["id"],),
        ).fetchall()
    return {"sessions": [dict(row) for row in rows]}


@app.post("/chat/sessions")
def create_session(
    request: CreateSessionRequest,
    user: dict = Depends(_current_user),
) -> dict:
    title = request.title.strip()
    if not title:
        raise HTTPException(status_code=422, detail="Conversation title must not be blank.")
    session_id = str(uuid4())
    now = datetime.now(timezone.utc).isoformat()
    with connect() as connection:
        connection.execute(
            """
            INSERT INTO chat_sessions (session_id, user_id, title, created_at, updated_at)
            VALUES (?, ?, ?, ?, ?)
            """,
            (session_id, user["id"], title, now, now),
        )
    return {
        "session_id": session_id,
        "title": title,
        "created_at": now,
        "updated_at": now,
    }


@app.get("/chat/sessions/{session_id}/messages")
def session_messages(session_id: str, user: dict = Depends(_current_user)) -> dict:
    _require_owned_session(user, session_id)
    with connect() as connection:
        rows = connection.execute(
            """
            SELECT question, answer, intent, created_at
            FROM chat_messages
            WHERE user_id = ? AND session_id = ?
            ORDER BY id
            """,
            (user["id"], session_id),
        ).fetchall()
    return {"session_id": session_id, "messages": [dict(row) for row in rows]}


@app.delete("/chat/sessions/{session_id}")
def delete_session(session_id: str, user: dict = Depends(_current_user)) -> dict:
    _require_owned_session(user, session_id)
    with connect() as connection:
        connection.execute(
            "DELETE FROM chat_sessions WHERE session_id = ? AND user_id = ?",
            (session_id, user["id"]),
        )
    return {"deleted": True, "session_id": session_id}


@app.get("/chat/history")
def chat_history(
    session_id: str | None = None,
    user: dict = Depends(_current_user),
) -> dict:
    if session_id:
        return session_messages(session_id, user)
    with connect() as connection:
        rows = connection.execute(
            """
            SELECT question, answer, intent, created_at
            FROM chat_messages WHERE user_id = ? ORDER BY id DESC LIMIT 50
            """,
            (user["id"],),
        ).fetchall()
    return {"messages": [dict(row) for row in reversed(rows)]}
