import os
import sqlite3
from contextlib import contextmanager
from pathlib import Path
from typing import Iterator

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


def get_table_counts() -> dict[str, int]:
    tables = ("customers", "products", "orders", "order_items")
    with connect() as connection:
        return {
            table: connection.execute(f"SELECT COUNT(*) FROM {table}").fetchone()[0]
            for table in tables
        }
