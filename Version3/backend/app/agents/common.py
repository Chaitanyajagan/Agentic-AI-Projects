from dataclasses import dataclass, field
from pathlib import Path
from typing import Any


PROMPTS_DIR = Path(__file__).resolve().parents[1] / "prompts"


@dataclass
class AgentResult:
    agent_name: str
    context: str
    system_prompt: str
    sources: list[dict[str, Any]] = field(default_factory=list)


def load_prompt(agent_name: str) -> str:
    prompt_path = PROMPTS_DIR / f"{agent_name}.txt"
    return prompt_path.read_text(encoding="utf-8").strip()
