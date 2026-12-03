"""Differential oracle (improvement P1-6): dump what Python ofxparse reads.

Usage: python scripts/oracle_ofxparse.py <dir> [<dir> ...] > oracle.json

For every ``*.ofx`` file in the given directories, prints the transactions
ofxparse 0.21 reads, per account, as ``[fitid, amount with 2 decimals,
YYYY-MM-DD]``. Files ofxparse cannot parse are left out. test/oracle.test.ts
compares this output with ofx-br's own reading of the same files.

Only run it over the repository's synthetic fixtures.
"""
import glob
import json
import os
import sys

import ofxparse


def main(dirs):
    out = {}
    for directory in dirs:
        for path in sorted(glob.glob(os.path.join(directory, "*.ofx"))):
            try:
                with open(path, "rb") as handle:
                    parsed = ofxparse.OfxParser.parse(handle)
            except Exception:  # noqa: BLE001 - a file ofxparse rejects is simply not compared
                continue
            key = os.path.relpath(path).replace(os.sep, "/")
            out[key] = [
                [
                    [str(t.id), "%.2f" % t.amount, t.date.strftime("%Y-%m-%d")]
                    for t in account.statement.transactions
                ]
                for account in parsed.accounts
            ]
    json.dump(out, sys.stdout, indent=1, sort_keys=True)
    sys.stdout.write("\n")


if __name__ == "__main__":
    main(sys.argv[1:])
