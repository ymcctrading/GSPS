"""PLAN 7.1b: N by a different method, a spreadsheet EMA at 1/20, recalculated by LibreOffice headless.

Column A: true range. B20 = AVERAGE(A1:A20); B(k) = B(k-1) + (A(k) - B(k-1))/20 for k > 20.
"""
from __future__ import annotations

import csv
import os
import shutil
import subprocess
import tempfile


def soffice_path():
    return shutil.which("soffice") or shutil.which("libreoffice")


def spreadsheet_n(tr_values, workdir=None):
    """Return N computed by LibreOffice from formulas (None before the 20th row)."""
    from openpyxl import Workbook

    exe = soffice_path()
    if exe is None:
        raise RuntimeError("LibreOffice (soffice) not installed")
    wd = workdir or tempfile.mkdtemp(prefix="src047-xlsx-")
    wb = Workbook()
    ws = wb.active
    for k, v in enumerate(tr_values, start=1):
        ws.cell(row=k, column=1, value=float(v))
        if k == 20:
            ws.cell(row=k, column=2, value="=AVERAGE(A1:A20)")
        elif k > 20:
            ws.cell(row=k, column=2, value=f"=B{k-1}+(A{k}-B{k-1})/20")
    src = os.path.join(wd, "n.xlsx")
    wb.save(src)
    subprocess.run([exe, "--headless", "--calc", "--convert-to", "csv:Text - txt - csv (StarCalc):44,34,76,1,,0,false,true,false,false,false",
                    "--outdir", wd, src], check=True, capture_output=True, timeout=180,
                   env={**os.environ, "HOME": wd})
    out = []
    with open(os.path.join(wd, "n.csv"), newline="") as f:
        for row in csv.reader(f):
            out.append(float(row[1]) if len(row) > 1 and row[1] != "" else None)
    return out
