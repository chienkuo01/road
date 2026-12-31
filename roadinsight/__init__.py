"""Shared paths for the RoadInsight application and its data tools."""
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
DATA = ROOT / "data"
