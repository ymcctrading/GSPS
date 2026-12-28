"""The one command for a real run of the owner's 20 rules:
python3 -m src047g.run dev FOLDER OUT --sha SHA --approval WORDS.
Same guards, data, baselines, labels and report as src047f.run; one arm."""
from src047f import run

from .engine import Config, Engine, Universe

ARMS = {"RULES20": {}}


def main(argv=None):
    run.main(argv, arms=ARMS, lab=(Engine, Config, Universe))


if __name__ == "__main__":
    main()
