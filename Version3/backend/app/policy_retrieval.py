from sklearn.feature_extraction.text import TfidfVectorizer
from sklearn.metrics.pairwise import cosine_similarity

from .database import connect


def retrieve_policies(
    question: str,
    topics: tuple[str, ...] | None = None,
    top_k: int = 3,
) -> list[dict]:
    with connect() as connection:
        if topics:
            placeholders = ",".join("?" for _ in topics)
            rows = connection.execute(
                f"SELECT id, topic, details FROM support_policies "
                f"WHERE topic IN ({placeholders})",
                topics,
            ).fetchall()
        else:
            rows = connection.execute(
                "SELECT id, topic, details FROM support_policies"
            ).fetchall()

    if not rows:
        return []

    documents = [f"{row['topic']}. {row['details']}" for row in rows]
    vectors = TfidfVectorizer(
        analyzer="char_wb",
        lowercase=True,
        ngram_range=(3, 5),
    ).fit_transform([question, *documents])
    scores = cosine_similarity(vectors[0:1], vectors[1:]).ravel()
    ranked = sorted(
        zip(rows, scores),
        key=lambda item: float(item[1]),
        reverse=True,
    )
    return [
        {
            "id": row["id"],
            "topic": row["topic"],
            "details": row["details"],
            "score": round(float(score), 4),
        }
        for row, score in ranked[:top_k]
        if score > 0
    ]
