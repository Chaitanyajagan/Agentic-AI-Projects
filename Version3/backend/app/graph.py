import os
import random
import time
from typing import Any, TypedDict

import httpx
from dotenv import load_dotenv
from langgraph.graph import END, START, StateGraph

from .agents import run_specialist
from .agents.common import AgentResult

load_dotenv()

AGENT_LABELS = {
    "intent_agent": "Intent router",
    "order_agent": "Order specialist",
    "product_agent": "Product specialist",
    "returns_agent": "Returns specialist",
    "loyalty_agent": "Loyalty specialist",
    "policy_agent": "Store policy specialist",
    "response_agent": "Response writer",
}

INTENT_TO_NODE = {
    "order": "order_agent",
    "product": "product_agent",
    "returns": "returns_agent",
    "loyalty": "loyalty_agent",
    "policy": "policy_agent",
}


class SupportState(TypedDict):
    customer_id: int
    session_id: str | None
    question: str
    intent: str
    agent_name: str
    context: str
    system_prompt: str
    sources: list[dict[str, Any]]
    answer: str
    llm_mode: str


def _intent_agent(state: SupportState) -> dict[str, str]:
    question = state["question"].lower()
    if any(word in question for word in ("return", "refund", "exchange", "damaged")):
        intent = "returns"
    elif any(word in question for word in ("order", "delivery", "tracking", "shipped")):
        intent = "order"
    elif any(word in question for word in ("product", "price", "stock", "available", "recommend")):
        intent = "product"
    elif any(word in question for word in ("points", "loyalty", "rewards", "membership")):
        intent = "loyalty"
    else:
        intent = "policy"
    return {"intent": intent}


def _specialist_node(agent_name: str):
    def run(state: SupportState) -> dict[str, Any]:
        result = run_specialist(
            agent_name,
            state["question"],
            state["customer_id"],
        )
        return {
            "agent_name": result.agent_name,
            "context": result.context,
            "system_prompt": result.system_prompt,
            "sources": result.sources,
        }

    return run


DEFAULT_GEMINI_MODEL = "gemini-2.5-flash"
DEFAULT_GEMINI_FALLBACK_MODELS = ("gemini-3.5-flash-lite",)
TRANSIENT_HTTP_STATUS_CODES = frozenset({429, 500, 502, 503, 504})
MAX_ATTEMPTS_PER_MODEL = 3
RETRY_BASE_DELAY_SECONDS = 0.75


def _normalize_model_name(name: str) -> str:
    return name.strip().removeprefix("models/")


def configured_gemini_model() -> str:
    raw = _normalize_model_name(os.getenv("GEMINI_MODEL", DEFAULT_GEMINI_MODEL))
    return raw or DEFAULT_GEMINI_MODEL


def configured_fallback_models(primary_model: str) -> list[str]:
    env_value = os.getenv("GEMINI_FALLBACK_MODELS")
    raw_models = DEFAULT_GEMINI_FALLBACK_MODELS if env_value is None else env_value.split(",")
    models: list[str] = []
    for entry in raw_models:
        normalized = _normalize_model_name(entry)
        if normalized and normalized != primary_model and normalized not in models:
            models.append(normalized)
    return models


def _gemini_error_message(response: httpx.Response, model: str) -> str:
    detail = response.reason_phrase or "Request failed"
    try:
        payload = response.json()
        message = payload.get("error", {}).get("message")
        if isinstance(message, str) and message.strip():
            detail = message.strip()
    except ValueError:
        pass
    return f"Gemini API returned {response.status_code} for {model}: {detail}"


def _extract_gemini_text(payload: dict[str, Any]) -> str:
    candidates = payload.get("candidates")
    if not isinstance(candidates, list) or not candidates:
        raise RuntimeError("Gemini returned no response candidates.")
    content = candidates[0].get("content") if isinstance(candidates[0], dict) else None
    parts = content.get("parts") if isinstance(content, dict) else None
    if not isinstance(parts, list):
        raise RuntimeError("Gemini returned an empty chat response.")
    answer = "".join(
        part["text"]
        for part in parts
        if isinstance(part, dict)
        and not part.get("thought")
        and isinstance(part.get("text"), str)
    ).strip()
    if not answer:
        raise RuntimeError("Gemini returned an empty chat response.")
    return answer


def _retry_delay(attempt: int, response: httpx.Response | None = None) -> float:
    if response is not None:
        retry_after = response.headers.get("Retry-After")
        if retry_after:
            try:
                return min(max(float(retry_after), 0.1), 5.0)
            except ValueError:
                pass
    return RETRY_BASE_DELAY_SECONDS * (2**attempt) + random.uniform(0.0, 0.3)


def _request_gemini(
    model: str,
    token: str,
    body: dict[str, Any],
    max_attempts: int,
) -> tuple[str | None, str | None]:
    """Attempt generateContent for one model; returns (answer, transient_error)."""
    url = f"https://generativelanguage.googleapis.com/v1beta/models/{model}:generateContent"
    headers = {"x-goog-api-key": token, "Content-Type": "application/json"}
    last_transient_error: str | None = None

    for attempt in range(max_attempts):
        try:
            response = httpx.post(url, headers=headers, json=body, timeout=30.0)
        except httpx.TransportError as error:
            last_transient_error = f"Gemini request failed for {model}: {error}"
            if attempt + 1 < max_attempts:
                time.sleep(_retry_delay(attempt))
                continue
            return None, last_transient_error

        if response.status_code == 200:
            try:
                payload = response.json()
            except ValueError as error:
                raise RuntimeError(f"Gemini returned invalid JSON for {model}.") from error
            return _extract_gemini_text(payload), None

        message = _gemini_error_message(response, model)
        if response.status_code not in TRANSIENT_HTTP_STATUS_CODES:
            raise RuntimeError(message)

        last_transient_error = message
        if attempt + 1 < max_attempts:
            time.sleep(_retry_delay(attempt, response))

    return None, last_transient_error


def _complete_response(
    question: str,
    context: str,
    system_prompt: str,
) -> tuple[str, str]:
    token = os.getenv("GEMINI_API_KEY")
    primary_model = configured_gemini_model()
    if not token:
        return (
            f"{context}\n\n"
            "This response uses the local demo knowledge base. Set GEMINI_API_KEY to enable "
            "Gemini model-generated answers.",
            "local-demo",
        )

    body = {
        "systemInstruction": {
            "parts": [{"text": system_prompt}],
        },
        "contents": [
            {
                "role": "user",
                "parts": [
                    {
                        "text": (
                            f"Customer question:\n{question}\n\n"
                            f"Verified store context:\n{context}"
                        )
                    }
                ],
            }
        ],
        "generationConfig": {
            "temperature": 0.2,
            "maxOutputTokens": 1024,
        },
    }

    candidates = [(primary_model, MAX_ATTEMPTS_PER_MODEL)]
    candidates.extend((model, 1) for model in configured_fallback_models(primary_model))

    last_error = f"Gemini API could not complete request for {primary_model}."
    for model, attempts in candidates:
        answer, transient_error = _request_gemini(model, token, body, attempts)
        if answer is not None:
            return answer, f"gemini:{model}"
        if transient_error:
            last_error = transient_error

    raise RuntimeError(last_error)


def _response_agent(state: SupportState) -> dict[str, str]:
    answer, llm_mode = _complete_response(
        state["question"],
        state["context"],
        state["system_prompt"],
    )
    return {"answer": answer, "llm_mode": llm_mode}


workflow = StateGraph(SupportState)
workflow.add_node("intent_agent", _intent_agent)
for intent in INTENT_TO_NODE:
    agent_name = intent
    node_name = INTENT_TO_NODE[intent]
    workflow.add_node(node_name, _specialist_node(agent_name))
workflow.add_node("response_agent", _response_agent)

workflow.add_edge(START, "intent_agent")
workflow.add_conditional_edges(
    "intent_agent",
    lambda state: INTENT_TO_NODE[state["intent"]],
    {node_name: node_name for node_name in INTENT_TO_NODE.values()},
)
for node_name in INTENT_TO_NODE.values():
    workflow.add_edge(node_name, "response_agent")
workflow.add_edge("response_agent", END)

support_graph = workflow.compile()


def _initial_state(
    customer_id: int,
    question: str,
    session_id: str | None = None,
) -> SupportState:
    return {
        "customer_id": customer_id,
        "session_id": session_id,
        "question": question,
        "intent": "",
        "agent_name": "",
        "context": "",
        "system_prompt": "",
        "sources": [],
        "answer": "",
        "llm_mode": "",
    }


def answer_question(
    customer_id: int,
    question: str,
    session_id: str | None = None,
) -> dict[str, Any]:
    result = support_graph.invoke(_initial_state(customer_id, question, session_id))
    return {
        "answer": result["answer"],
        "intent": result["intent"],
        "llm_mode": result["llm_mode"],
        "sources": result["sources"],
        "agent": result["agent_name"],
        "session_id": result["session_id"],
    }


def answer_with_agent(agent_name: str, customer_id: int, question: str) -> dict[str, Any]:
    result: AgentResult = run_specialist(agent_name, question, customer_id)
    answer, llm_mode = _complete_response(question, result.context, result.system_prompt)
    return {
        "agent": result.agent_name,
        "answer": answer,
        "context": result.context,
        "sources": result.sources,
        "llm_mode": llm_mode,
    }


def stream_question(
    customer_id: int,
    question: str,
    session_id: str | None = None,
):
    state = _initial_state(customer_id, question, session_id)
    for update in support_graph.stream(state, stream_mode="updates"):
        for node_name, values in update.items():
            state.update(values)
            yield {
                "type": "progress",
                "agent": node_name,
                "label": AGENT_LABELS[node_name],
                "status": "completed",
                "intent": state["intent"],
            }
    yield {
        "type": "answer",
        "answer": state["answer"],
        "intent": state["intent"],
        "llm_mode": state["llm_mode"],
        "sources": state["sources"],
        "agent": state["agent_name"],
        "session_id": state["session_id"],
    }
