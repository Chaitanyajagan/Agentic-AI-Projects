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
- SQLite-backed account records, hashed passwords, opaque bearer sessions, synthetic retail data, and per-user chat history.
- Customer-scoped order lookup, product catalog matching, return/refund guidance, loyalty disclaimer, and store-policy information.
- Optional Google Gemini (`gemini-2.5-flash`) responses; local demo responses work without an API key.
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
    Q[Question + authenticated customer_id] --> I[Intent router]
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
| `question` | `str` | Customer's message. |
| `intent` | `str` | Router result: `order`, `product`, `returns`, `loyalty`, or `policy`. |
| `context` | `str` | Text facts retrieved/prepared by the selected specialist. |
| `answer` | `str` | Final customer-facing response. |
| `llm_mode` | `str` | `local-demo` or `gemini:<model>`. |

### Node-by-node inputs and outputs

| Graph node | Reads from state | Writes to state | Responsibility |
|---|---|---|---|
| `intent_agent` — Intent router | `question` | `intent` | Case-insensitive keyword routing. Priority is returns, order, product, loyalty, then policy as the default. |
| `order_agent` — Order specialist | `question`, `customer_id` | `context` | If the question contains an `order` number, looks up that order only for the signed-in customer. Otherwise returns that customer's latest order. Context includes order ID, status, date, and total; missing/unauthorized IDs produce a not-found explanation. |
| `product_agent` — Product specialist | `question` | `context` | Searches product name/category text for question terms and returns up to five catalog matches with category, price, and stock. If no useful term is available, returns the first five catalog rows. |
| `returns_agent` — Returns specialist | No state fields beyond the shared state are needed | `context` | Reads the `returns` and `refunds` policy rows, including the demo 30-day return window and refund timing. |
| `loyalty_agent` — Loyalty specialist | No state fields beyond the shared state are needed | `context` | States that loyalty balances are not implemented in the demo and instructs the response writer not to invent points. |
| `policy_agent` — Store-policy specialist | No state fields beyond the shared state are needed | `context` | Reads all policy rows (shipping, returns, refunds, payments, contact). It is also the fallback branch for general questions. |
| `response_agent` — Response writer | `question`, `context` | `answer`, `llm_mode` | With `GEMINI_API_KEY`, sends the question and retrieved context to the configured Gemini model (`gemini-2.5-flash` by default) and instructs it not to invent facts. Without a key, produces an explicitly labelled local knowledge-base response. Provider errors are surfaced; they do not silently fall back. |

**Per-turn execution:** router → one specialist → response writer. There are seven registered graph nodes, not seven model calls per message. The router and specialists use application logic/SQLite; only the response writer calls the configured language model.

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

### Chat

`POST /chat/stream` accepts a JSON body containing `message`. It first validates the bearer session, then streams one Server-Sent Events (SSE) frame after each graph node completes. The React progress bar advances as the router, selected specialist, and response writer finish. The final event includes the answer and is saved to that user's history.

Example progress frame:

```text
data: {"type":"progress","agent":"order_agent","label":"Order specialist","status":"completed","intent":"order"}
```

Example final frame:

```text
data: {"type":"answer","answer":"...","intent":"order","llm_mode":"local-demo"}
```

The non-streaming `POST /chat` endpoint is also available for scripts and API clients.

## Requirements and setup

- Python 3.10+
- Node.js 18+ and npm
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

Open <http://localhost:5173>. Vite proxies `/api` to FastAPI at `http://127.0.0.1:8000`.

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
| `POST` | `/chat` | Bearer | Run one chat turn and return one JSON response. |
| `POST` | `/chat/stream` | Bearer | Run one chat turn and stream graph progress plus final JSON data as SSE. |
| `GET` | `/chat/history` | Bearer | Return up to the latest 50 messages for the signed-in user. |

Both chat POST endpoints accept `{"message":"..."}`. Messages must contain 1–2,000 characters. Protected endpoints require `Authorization: Bearer <access_token>`. Login failures return `401`; upstream Gemini errors on `/chat` return `502`, while streaming errors are sent as an SSE `error` event.

## Database and seed data

- `backend/sql/schema.sql` defines customers, products, orders, order items, support policies, users, auth tokens, and chat messages.
- `backend/sql/seed.sql` uses recursive SQLite CTEs to create exactly 1,000 customers, 1,000 products, 1,000 orders, and 1,000 order items, plus five policy records.
- `backend/app/database.py` initializes schema/seeds empty data and creates the two demo accounts.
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

Tests cover seeded row counts, invalid login, protected chat, order ownership, returns-policy response, user-scoped chat history, and streamed agent progress.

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
│   │   ├── agents.py       # State, seven graph nodes, routing, LLM and stream helpers
│   │   ├── auth_utils.py   # PBKDF2 hashing and password verification
│   │   ├── database.py    # SQLite access, schema initialization, demo users
│   │   └── main.py        # FastAPI auth, chat, history, and health routes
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
