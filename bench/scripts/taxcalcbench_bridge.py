#!/usr/bin/env python3
"""TaxCalcBench bridge: the publisher's own TY25 prompt and scorer, run from the pinned checkout.

`load` prints every case. `grade` reads {"case": id, "returns": [text]} from stdin and prints one
verdict per return, after the return built from the case's own answers.

The publisher's scorer reads a line it cannot find as 0, so leaving out a line whose right value is 0
costs nothing there. Here such a line is wrong: every scored line must be given exactly once, with an
amount the publisher's parser can read. A blank amount is 0, as the publisher's prompt tells the model.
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
        amounts = {label: [] for label in answers}
        for line in text.splitlines():
            parts = [part.strip() for part in line.split("|")]
            if len(parts) >= 3 and parts[0] in amounts:
                amounts[parts[0]].append(parts[-1])
        unread = [
            label
            for label, given in amounts.items()
            if len(given) != 1
            or (re.search("[1-9]", given[0]) and scorer.parse_money_amount(given[0]) == 0)
        ]
        official = scorer.evaluate(text, answers_xml, TY25, jurisdiction)
        credited = sum(answers[label] == 0 for label in unread)
        return {
            "lines": len(answers),
            "linesRight": round(official.correct_by_line_score * len(answers)) - credited,
            "unread": unread,
            "publisherStrict": official.strictly_correct_return,
            "publisherLineScore": official.correct_by_line_score,
            "publisherReport": official.report,
        }

    right_return = "\n".join(f"{label} | | {amount}" for label, amount in answers.items())
    return {"rightReturn": right_return, "verdicts": [verdict(text) for text in returns]}


print(json.dumps(list(load()) if MODE == "load" else grade(**json.load(sys.stdin))))
