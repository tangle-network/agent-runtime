#!/usr/bin/env python3
"""TaxCalcBench bridge: the publisher's own TY25 prompt and scorer, run from the pinned checkout.

`load` prints every case. `grade` reads {"case": id, "returns": [text]} from stdin and prints one
verdict per return, after the return built from the case's own answers.

The publisher's scorer reads a line it cannot find, or an amount it cannot parse, as 0, so leaving out a
line whose right value is 0 costs nothing there. Here that line is right only when the return gives it
once and says 0 or leaves the amount blank, as the publisher's prompt tells the model to. Any other text,
such as "Undetermined", is no answer. Nothing else changes.
"""

import json
import re
import sys
from pathlib import Path

sys.dont_write_bytecode = True
MODE, CHECKOUT = sys.argv[1], Path(sys.argv[2])
sys.path.insert(0, str(CHECKOUT))

from lxml import etree  # noqa: E402
from tax_calc_bench.config import TY25, jurisdiction_from_test_name  # noqa: E402
from tax_calc_bench.tax_return_evaluator import TaxReturnEvaluator  # noqa: E402
from tax_calc_bench.ty25_prompt import build_ty25_tax_return_prompt  # noqa: E402
from tax_calc_bench.ty25_scoring import get_ty25_scoring_fields  # noqa: E402

CASES = CHECKOUT / "tax_calc_bench" / "ty25" / "test_data"


def load():
    for case in sorted(path.parent for path in CASES.glob("*/output.xml")):
        pdfs = sorted(path.name for path in (case / "input").glob("*.pdf"))
        if not pdfs:
            raise FileNotFoundError(f"no PDF inputs for {case.name}")
        jurisdiction = jurisdiction_from_test_name(case.name)
        remaining = (case / "input" / "remaining_data.json").read_text(encoding="utf-8")
        prompt = build_ty25_tax_return_prompt(jurisdiction, remaining, pdfs, case.name)
        yield {"id": case.name, "jurisdiction": jurisdiction, "prompt": prompt, "pdfs": pdfs}


def grade(case, returns):
    scorer = TaxReturnEvaluator()
    jurisdiction = jurisdiction_from_test_name(case)
    answers_xml = (CASES / case / "output.xml").read_text(encoding="utf-8")
    tree = etree.fromstring(answers_xml.encode("utf-8"))
    answers = {
        field.label: scorer.parse_xml_value(tree, field.xpath)
        for field in get_ty25_scoring_fields(jurisdiction)
    }

    def verdict(text):
        by_label, by_number = {}, {}
        for line in text.splitlines():
            parts = [part.strip() for part in line.split("|")]
            if len(parts) >= 2:
                by_label.setdefault(parts[0], []).append(parts[-1])
                by_number.setdefault(parts[0].split(":")[0], []).append(parts[-1])

        def says_zero(label):
            # Models reword labels and add web links to them, so the line's number also finds it.
            given = by_label.get(label) or by_number.get(label.split(":")[0], [])
            if len(given) != 1:
                return False
            number = re.search(r"\d[\d,.]*", given[0])
            if number:
                return not re.search("[1-9]", number[0])
            return re.sub(r"[\W_]", "", given[0]).lower() in ("", "blank")

        official = scorer.evaluate(text, answers_xml, TY25, jurisdiction)
        not_given = [
            label
            for label, answer in answers.items()
            if answer == 0
            and scorer.parse_generated_scored_value(text, label) == 0
            and not says_zero(label)
        ]
        return {
            "lines": len(answers),
            "linesRight": round(official.correct_by_line_score * len(answers)) - len(not_given),
            "zeroLinesNotGiven": not_given,
            "publisherStrict": official.strictly_correct_return,
            "publisherLineScore": official.correct_by_line_score,
            "publisherReport": official.report,
        }

    right_return = "\n".join(f"{label} | | {amount}" for label, amount in answers.items())
    return {"rightReturn": right_return, "verdicts": [verdict(text) for text in returns]}


print(json.dumps(list(load()) if MODE == "load" else grade(**json.load(sys.stdin))))
