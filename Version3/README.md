# Northstar Retail Support Chatbot

A runnable retail customer-support demo built with React, FastAPI, LangGraph, and SQLite. It routes questions to one of five specialized support agents, then generates a grounded answer with Google Gemini (`gemini-2.5-flash`) when configured. Without an API key, it uses the local database/policy context and explicitly labels the response as demo mode.

## Contents

- [Features](#features)
- [Architecture](#architecture)
- [Agent reference](#agent-reference)
- [Request and streaming flows](#request-and-streaming-flows)
- [Requirements and setup](#requirements-and-setup)
- [Demo accounts](#demo-accounts)
- [API reference](#api-reference)
- [Database and seed data](#database-and-seed-data)
- [Tests and build](#tests-and-build)
- [Configuration](#configuration)
- [Security and production notes](#security-and-production-notes)

## Features

- React login and chat interface with a progress bar driven by actual LangGraph node completion events.
- Seven LangGraph nodes: one intent router, five specialized agents, and one response writer.
- Five specialist implementations in separate Python files, each paired with its own prompt template.
- A post-login workspace with Overview, Support chat, Agent workspace, and per-user saved conversations.
- SQLite-backed account records, hashed passwords, bearer authentication, UUID conversation sessions, synthetic retail data, and session-scoped chat history.
- Customer-scoped order lookup, product catalog matching, return/refund guidance, loyalty disclaimer, and store-policy information.
- Policy and returns agents retrieve relevant documents with TF-IDF similarity and pass retrieved policy text and source references to the answer generator.
- Separate authenticated FastAPI endpoints to call each specialist directly.
- The frontend opens directly into the authenticated support workspace after session validation and shows a clear loading/error state instead of briefly reverting to the login form.
- Optional Google Gemini (`gemini-2.5-flash`) responses with retry/fallback; local demo responses work without an API key.
- SQL scripts that generate exactly 1,000 customers, 1,000 products, 1,000 orders, and 1,000 order items.

## Architecture

### Diagram 1 — LangGraph routing

Every turn enters the intent router and then runs exactly one specialist branch. The selected specialist supplies store context to the response writer.

```mermaid
flowchart TD
    START([START]) --> R[intent_agent<br/>classify question]
    R -->|order| O[order_agent]
    R -->|product| P[product_agent]
    R -->|returns| RT[returns_agent]
    R -->|loyalty| L[loyalty_agent]
    R -->|policy or other| S[policy_agent]
    O --> W[response_agent]
    P --> W
    RT --> W
    L --> W
    S --> W
    W --> END([END])
```

### Diagram 2 — Shared graph state

LangGraph merges each node's returned fields into the state. Specialists populate `context`; the response writer reads that context and fills in `answer` and `llm_mode`.

```mermaid
flowchart LR
    Q[Question + customer_id + conversation session_id] --> I[Intent router]
    I -->|intent| B{Route}
    B --> A[One specialist]
    A -->|context| C[(Shared SupportState)]
    C --> G[Response writer]
    Q --> G
    G -->|answer + llm_mode| API[FastAPI response or SSE answer event]
```

### Diagram 3 — Browser, API, and data flow

```mermaid
sequenceDiagram
    actor Customer
    participant UI as React UI
    participant API as FastAPI
    participant DB as SQLite
    participant Graph as LangGraph
    participant Model as Gemini (optional)

    Customer->>UI: Sign in
    UI->>API: POST /auth/login
    API->>DB: Verify password hash; create session token hash
    API-->>UI: Bearer access token
    Customer->>UI: Send support question
    UI->>API: POST /chat/stream + Bearer token
    API->>DB: Resolve authenticated user/customer
    API->>Graph: Invoke graph with customer_id and question
    Graph-->>API: Completed node update
    API-->>UI: SSE progress event
    Graph->>DB: Selected specialist reads order/product/policy data
    Graph->>Model: Generate grounded response if GEMINI_API_KEY is set
    Model-->>Graph: Answer text
    Graph-->>API: Final answer, intent, and model mode
    API-->>UI: SSE final answer event
    API->>DB: Save question and answer to user's chat history
```

## Agent reference

All nodes receive the current `SupportState`; the table lists the fields each node actually reads and returns. Agent “input/output” means LangGraph state fields, not separate HTTP endpoints.

### Shared `SupportState`

| Field | Type | Purpose |
|---|---|---|
| `customer_id` | `int` | Customer attached to the authenticated account; used to scope order queries. |
| `session_id` | `str \| None` | Conversation UUID linked to persisted messages. |
| `question` | `str` | Customer's message. |
| `intent` | `str` | Router result: `order`, `product`, `returns`, `loyalty`, or `policy`. |
| `agent_name` | `str` | Specialist selected for this turn. |
| `context` | `str` | Text facts retrieved/prepared by the selected specialist. |
| `system_prompt` | `str` | The selected specialist's prompt template. |
| `sources` | `list[dict]` | Retrieved database source references, including policy relevance scores. |
| `answer` | `str` | Final customer-facing response. |
| `llm_mode` | `str` | `local-demo` or `gemini:<model>`. |

### Node-by-node inputs and outputs

| Graph node | Reads from state | Writes to state | Responsibility |
|---|---|---|---|
| `intent_agent` — Intent router | `question` | `intent` | Case-insensitive keyword routing. Priority is returns, order, product, loyalty, then policy as the default. |
| `order_agent` — Order specialist | `question`, `customer_id` | `agent_name`, `context`, `system_prompt`, `sources` | If the question contains an `order` number, looks up that order only for the signed-in customer. Otherwise returns that customer's latest order. Context includes order ID, status, date, and total; missing/unauthorized IDs produce a not-found explanation. |
| `product_agent` — Product specialist | `question` | `agent_name`, `context`, `system_prompt`, `sources` | Searches product name/category text for question terms and returns up to five catalog matches with category, price, and stock. |
| `returns_agent` — Returns specialist | `question` | `agent_name`, `context`, `system_prompt`, `sources` | Retrieves relevant return/refund passages from SQLite with the TF-IDF RAG retriever. The prompt requires the answer to stay within those passages. |
| `loyalty_agent` — Loyalty specialist | No specialist-specific fields | `agent_name`, `context`, `system_prompt`, `sources` | States that loyalty balances are not implemented in the demo and instructs the response writer not to invent points. |
| `policy_agent` — Store-policy specialist | `question` | `agent_name`, `context`, `system_prompt`, `sources` | Retrieves relevant shipping, returns, refunds, payments, or contact policy passages with the same TF-IDF RAG retriever. It is also the fallback branch for general questions. |
| `response_agent` — Response writer | `question`, `context`, `system_prompt` | `answer`, `llm_mode` | With `GEMINI_API_KEY`, sends the selected specialist prompt, question, and retrieved context to the configured Gemini model (`gemini-2.5-flash` by default, with transient retry and fallback). Without a key, produces an explicitly labelled local knowledge-base response. Provider errors are surfaced; they do not silently fall back to demo mode. |

**Per-turn execution:** router → one specialist → response writer. There are seven registered graph nodes, not seven model calls per message. The router and specialist implementations use application logic/SQLite; only the response writer calls the configured language model.

### Specialist files and prompt templates

| Specialist | Implementation | Prompt template | Main data source |
|---|---|---|---|
| Order | `backend/app/agents/order_agent.py` | `backend/app/prompts/order.txt` | The signed-in customer's orders |
| Product | `backend/app/agents/product_agent.py` | `backend/app/prompts/product.txt` | Product catalog |
| Returns | `backend/app/agents/returns_agent.py` | `backend/app/prompts/returns.txt` | Retrieved returns/refunds policies |
| Loyalty | `backend/app/agents/loyalty_agent.py` | `backend/app/prompts/loyalty.txt` | Demo capability statement; no balance data |
| Store policy | `backend/app/agents/policy_agent.py` | `backend/app/prompts/policy.txt` | Retrieved policy passages |

`backend/app/policy_retrieval.py` implements the local RAG retriever. It reads policy documents from `support_policies`, computes character n-gram TF-IDF vectors for the question and documents, ranks by cosine similarity, and returns matching text with IDs, topics, and scores. The matched text is passed as grounding context to the response writer; source references are returned to the API and displayed in the UI. No external vector database or embedding service is required.

### Intent matching rules

The router checks question text in this order:

1. `returns`: contains `return`, `refund`, `exchange`, or `damaged`.
2. `order`: contains `order`, `delivery`, `tracking`, or `shipped`.
3. `product`: contains `product`, `price`, `stock`, `available`, or `recommend`.
4. `loyalty`: contains `points`, `loyalty`, `rewards`, or `membership`.
5. Otherwise routes to `policy`.

Because this demo uses keyword routing, a mixed question follows the first matching category above. Extend `_intent_agent` and its conditional route map together when adding an intent.

## Request and streaming flows

### Authentication

1. The browser sends email/password to `POST /auth/login`.
2. FastAPI verifies the stored PBKDF2-SHA256 password hash.
3. A random bearer token is issued; only its SHA-256 digest is stored in SQLite, with a 12-hour expiry.
4. Protected routes resolve that token to a user and customer ID.

Conversation sessions are separate from login sessions. Each conversation receives a UUID stored in `chat_sessions`; each message stores both its owner and `session_id`. Every conversation read verifies ownership. Existing databases are migrated at startup, and messages from before session support are attached to a generated legacy conversation.

### Chat

`POST /chat/stream` accepts a JSON body containing `message` and an optional `session_id`. If omitted, the API creates a conversation. It validates that the session belongs to the signed-in user, then streams one Server-Sent Events (SSE) frame after each graph node completes. The React progress bar advances as the router, selected specialist, and response writer finish. The final event includes the answer, specialist, source references, and session ID; the message is saved to that conversation.

Example progress frame:

```text
data: {"type":"progress","agent":"order_agent","label":"Order specialist","status":"completed","intent":"order"}
```

Example final frame:

```text
data: {"type":"answer","answer":"...","intent":"order","llm_mode":"local-demo"}
```

The non-streaming `POST /chat` endpoint is also available for scripts and API clients. Both chat routes accept the same `message` and optional `session_id` fields.

### Calling a specialist directly

The five independent endpoints use the same specialist implementation, prompt, and answer generation as the graph:

```http
POST /agents/policy
Authorization: Bearer <access_token>
Content-Type: application/json

{"question":"How long does standard shipping take?"}
```

The response contains `agent`, `answer`, `context`, `sources`, and `llm_mode`. Available paths are `/agents/order`, `/agents/product`, `/agents/returns`, `/agents/loyalty`, and `/agents/policy`. All require authentication; order results remain scoped to the logged-in customer's account.

## Requirements and setup

- Python 3.10+
- Node.js 18+ and npm
- `scikit-learn` (installed from `backend/requirements.txt`) for local TF-IDF policy retrieval
- Gemini API key only if model-generated responses are desired

Open two PowerShell terminals from the project folder.

### 1. Backend

```powershell
cd backend
python -m venv .venv
.\.venv\Scripts\Activate.ps1
python -m pip install -r requirements.txt
Copy-Item .env.example .env
```

To enable Gemini, add a newly generated key to `backend/.env`:

```dotenv
GEMINI_API_KEY=your-new-key
GEMINI_MODEL=gemini-2.5-flash
GEMINI_FALLBACK_MODELS=gemini-3.5-flash-lite
```

Do not commit or share `.env`; it is excluded from version control. Start FastAPI:

```powershell
uvicorn app.main:app --reload
```

The service is at <http://127.0.0.1:8000>; interactive API docs are at <http://127.0.0.1:8000/docs>. Startup creates `backend/data/retail.db` and seeds it if its customer table is empty.

### 2. Frontend

```powershell
cd frontend
npm install
npm run dev
```

Open <http://localhost:5173>. Vite proxies `/api` to FastAPI at `http://127.0.0.1:8000`. After login, the workspace has three internal pages: **Overview**, **Support chat**, and **Agent workspace**. The conversation list in the left navigation creates, selects, and reloads saved chat sessions. The Agent workspace lets the signed-in user call each specialist endpoint independently and view its answer and retrieved sources.

## Demo accounts

| Role | Email | Password |
|---|---|---|
| Customer | `demo@retail.test` | `Demo123!` |
| Admin demo account | `admin@retail.test` | `Admin123!` |

Both accounts are development fixtures; they are not production credentials.

## API reference

| Method | Path | Auth | Purpose |
|---|---|---|---|
| `GET` | `/health` | No | Status, configured model mode, and row counts. |
| `POST` | `/auth/login` | No | Sign in and receive bearer token. Body: `{"email":"...","password":"..."}`. |
| `GET` | `/auth/me` | Bearer | Return current email and role. |
| `GET` | `/agents` | Bearer | List independently callable specialist agents. |
| `POST` | `/agents/order` | Bearer | Run the order specialist directly. Body: `{"question":"..."}`. |
| `POST` | `/agents/product` | Bearer | Run the product specialist directly. |
| `POST` | `/agents/returns` | Bearer | Run the returns RAG specialist directly. |
| `POST` | `/agents/loyalty` | Bearer | Run the loyalty specialist directly. |
| `POST` | `/agents/policy` | Bearer | Run the policy RAG specialist directly. |
| `POST` | `/chat/sessions` | Bearer | Create a conversation and return its UUID. Optional body: `{"title":"..."}`. |
| `GET` | `/chat/sessions` | Bearer | List conversations owned by the signed-in user. |
| `GET` | `/chat/sessions/{session_id}/messages` | Bearer | Load messages for an owned conversation. |
| `DELETE` | `/chat/sessions/{session_id}` | Bearer | Delete an owned conversation and its messages. |
| `POST` | `/chat` | Bearer | Run one chat turn and return JSON. |
| `POST` | `/chat/stream` | Bearer | Run one chat turn and stream node progress plus the final answer as SSE. |
| `GET` | `/chat/history` | Bearer | Return recent messages; optional `session_id` scopes history to one conversation. |

Chat POST endpoints accept `{"message":"...","session_id":"<uuid>"}`; the `session_id` can be omitted to create a conversation automatically. Direct agent endpoints accept `{"question":"..."}`. Messages/questions must contain 1–2,000 characters. Protected endpoints require `Authorization: Bearer <access_token>`. Login failures return `401`; requests for another user's conversation return `404`; upstream Gemini errors on JSON endpoints return `502`, while streaming errors are sent as an SSE `error` event.

## Database and seed data

- `backend/sql/schema.sql` defines customers, products, orders, order items, support policies, users, auth tokens, chat sessions, and session-linked chat messages.
- `backend/sql/seed.sql` uses recursive SQLite CTEs to create exactly 1,000 customers, 1,000 products, 1,000 orders, and 1,000 order items, plus five policy records.
- `backend/app/database.py` initializes schema/seeds empty data, creates the two demo accounts and starter conversations, and migrates older chat history to conversation IDs.
- Set `RETAIL_DB_PATH` to select another SQLite database path.

All seeded customers/orders/products are synthetic; use this dataset only for development and tests.

## Tests and build

Backend tests (from `backend`):

```powershell
python -m unittest discover -s tests -v
```

Frontend production build (from `frontend`):

```powershell
npm install
npm run build
```

Tests cover seeded row counts, legacy database migration, invalid login, protected chat, order ownership, all five independent agent endpoints, policy retrieval and sources, session creation/ownership/history, returns-policy response, and streamed agent progress.

## Configuration

| Variable | Default | Description |
|---|---|---|
| `GEMINI_API_KEY` | unset | Enables Gemini model-generated responses. Keep secret. |
| `GEMINI_MODEL` | `gemini-2.5-flash` | Primary Gemini model name available to the API account. |
| `GEMINI_FALLBACK_MODELS` | `gemini-3.5-flash-lite` | Comma-separated fallback Gemini models used if the primary returns transient `429`/`5xx` errors after retries. Set empty to disable fallback. |
| `RETAIL_DB_PATH` | `backend/data/retail.db` | SQLite file location. |
| `CORS_ORIGINS` | `http://localhost:5173,http://127.0.0.1:5173` | Comma-separated allowed browser origins. |

`backend/.env.example` lists the supported settings. The application sends the Gemini key only to `https://generativelanguage.googleapis.com/v1beta/models/<model>:generateContent`. If the key is absent, `/health` reports `local-demo`; with a key, it reports `gemini`.

## Project layout

```text
retail-support-chatbot/
├── README.md
├── backend/
│   ├── .env.example
│   ├── requirements.txt
│   ├── app/
│   │   ├── agents/         # Five independently callable specialist implementations
│   │   │   ├── order_agent.py
│   │   │   ├── product_agent.py
│   │   │   ├── returns_agent.py
│   │   │   ├── loyalty_agent.py
│   │   │   └── policy_agent.py
│   │   ├── prompts/        # One separate system prompt per specialist
│   │   ├── graph.py        # Seven-node LangGraph, orchestration, response generation
│   │   ├── policy_retrieval.py # TF-IDF RAG retrieval for policy data
│   │   ├── auth_utils.py   # PBKDF2 hashing and password verification
│   │   ├── database.py     # SQLite, migrations, starter sessions, demo users
│   │   └── main.py         # FastAPI auth, agent, session, and chat routes
│   ├── sql/
│   │   ├── schema.sql
│   │   └── seed.sql
│   └── tests/
│       └── test_api.py
└── frontend/
    ├── package.json
    ├── vite.config.js
    └── src/
        ├── App.jsx
        ├── main.jsx
        └── styles.css
```

## Security and production notes

This is a teaching/demo project. It uses synthetic data and fixed demo accounts. Before production, replace demo account seeding, add account lifecycle and token revocation, rate limiting, HTTPS, appropriate CSRF protections, strict trusted CORS origins, database backups/migrations, monitoring, and documented data retention. Never put API keys in source, chat messages, or browser code.
