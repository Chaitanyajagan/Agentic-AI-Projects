import os
import sqlite3
from contextlib import contextmanager
from datetime import datetime, timezone
from pathlib import Path
from typing import Iterator
from uuid import uuid4

from .auth_utils import hash_password

BACKEND_DIR = Path(__file__).resolve().parents[1]
SCHEMA_FILE = BACKEND_DIR / "sql" / "schema.sql"
SEED_FILE = BACKEND_DIR / "sql" / "seed.sql"


def database_path() -> Path:
    return Path(os.getenv("RETAIL_DB_PATH", str(BACKEND_DIR / "data" / "retail.db")))


@contextmanager
def connect() -> Iterator[sqlite3.Connection]:
    path = database_path()
    path.parent.mkdir(parents=True, exist_ok=True)
    connection = sqlite3.connect(path)
    connection.row_factory = sqlite3.Row
    connection.execute("PRAGMA foreign_keys = ON")
    try:
        yield connection
        connection.commit()
    except Exception:
        connection.rollback()
        raise
    finally:
        connection.close()


def initialize_database() -> None:
    with connect() as connection:
        connection.executescript(SCHEMA_FILE.read_text(encoding="utf-8"))
        message_columns = {
            row["name"] for row in connection.execute("PRAGMA table_info(chat_messages)")
        }
        if "session_id" not in message_columns:
            connection.execute(
                "ALTER TABLE chat_messages ADD COLUMN session_id TEXT "
                "REFERENCES chat_sessions(session_id) ON DELETE CASCADE"
            )
        connection.execute(
            "CREATE INDEX IF NOT EXISTS idx_chat_messages_session_id "
            "ON chat_messages(session_id)"
        )

        customer_count = connection.execute("SELECT COUNT(*) FROM customers").fetchone()[0]
        if customer_count == 0:
            connection.executescript(SEED_FILE.read_text(encoding="utf-8"))

        demo_users = (
            ("demo@retail.test", "Demo123!", 1, "customer"),
            ("admin@retail.test", "Admin123!", 2, "admin"),
        )
        for email, password, customer_id, role in demo_users:
            exists = connection.execute(
                "SELECT 1 FROM users WHERE email = ?", (email,)
            ).fetchone()
            if exists is None:
                connection.execute(
                    """
                    INSERT INTO users (email, password_hash, customer_id, role)
                    VALUES (?, ?, ?, ?)
                    """,
                    (email, hash_password(password), customer_id, role),
                )

        now = datetime.now(timezone.utc).isoformat()
        users = connection.execute("SELECT id FROM users").fetchall()
        for user in users:
            session = connection.execute(
                """
                SELECT session_id FROM chat_sessions
                WHERE user_id = ? ORDER BY updated_at DESC LIMIT 1
                """,
                (user["id"],),
            ).fetchone()
            if session is None:
                session_id = str(uuid4())
                message_count = connection.execute(
                    "SELECT COUNT(*) FROM chat_messages WHERE user_id = ?",
                    (user["id"],),
                ).fetchone()[0]
                title = "Previous conversation" if message_count else "New conversation"
                connection.execute(
                    """
                    INSERT INTO chat_sessions (session_id, user_id, title, created_at, updated_at)
                    VALUES (?, ?, ?, ?, ?)
                    """,
                    (session_id, user["id"], title, now, now),
                )
                connection.execute(
                    """
                    UPDATE chat_messages SET session_id = ?
                    WHERE user_id = ? AND session_id IS NULL
                    """,
                    (session_id, user["id"]),
                )


def get_table_counts() -> dict[str, int]:
    tables = ("customers", "products", "orders", "order_items")
    with connect() as connection:
        return {
            table: connection.execute(f"SELECT COUNT(*) FROM {table}").fetchone()[0]
            for table in tables
        }
