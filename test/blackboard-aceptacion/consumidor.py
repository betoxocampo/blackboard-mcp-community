"""Ensayo local. Ejecutar desde la carpeta de trabajo del ensayo."""
import argparse
import json
import os
from pathlib import Path
import sqlite3

VIEWS = ("alerts", "cancellationCandidates")
FIXTURES = Path(__file__).resolve().parent / "fixtures"


def open_state():
    if not Path.cwd().resolve().is_relative_to(FIXTURES.parent) or Path("estado.sqlite").is_symlink():
        raise ValueError("Ejecutar dentro de blackboard-aceptacion con estado local")
    db = sqlite3.connect("estado.sqlite")
    db.executescript("""
        PRAGMA temp_store=MEMORY;
        CREATE TABLE IF NOT EXISTS progreso (id INTEGER PRIMARY KEY, cursor INTEGER);
        INSERT OR IGNORE INTO progreso VALUES (1,10);
        CREATE TABLE IF NOT EXISTS acciones (
            item TEXT, tipo TEXT, fecha TEXT, revision INTEGER, estado TEXT,
            intentos INTEGER DEFAULT 0, PRIMARY KEY(item,tipo,fecha,revision));
        CREATE TABLE IF NOT EXISTS destino (
            item TEXT, tipo TEXT, fecha TEXT, revision INTEGER,
            PRIMARY KEY(item,tipo,fecha,revision));
    """)
    return db


def cursor(db):
    return db.execute("SELECT cursor FROM progreso WHERE id=1").fetchone()[0]


def inspect(db):
    rows = db.execute("SELECT * FROM acciones ORDER BY rowid")
    return dict(cursor=cursor(db), acciones=[list(row) for row in rows],
                efectos=db.execute("SELECT count(*) FROM destino").fetchone()[0])


def enqueue(db, batch):
    sections = batch.get("sections", {})
    end = batch.get("nextSince")
    safe = (batch.get("complete") is True and type(end) is int
            and end > cursor(db) and batch.get("since") == cursor(db)
            and all(value == "ok" for value in sections.values()))
    with db:
        for view in VIEWS:
            if sections.get(view) != "ok" or not isinstance(batch.get(view), list):
                safe = False
                continue
            for item in batch[view]:
                if not isinstance(item, dict) or not all(
                    isinstance(item.get(k), str) and item[k].strip()
                    for k in ("id", "action", "date")
                ) or type(item.get("revision")) is not int:
                    safe = False
                    continue
                db.execute("""INSERT OR IGNORE INTO acciones
                    VALUES (?,?,?,?,'pendiente',0)""",
                    (item["id"], item["action"], item["date"], item["revision"]))
    return safe


def consume(db, batch, cut=None):
    if batch.get("since") != cursor(db):
        return "fuera_de_secuencia"
    safe = enqueue(db, batch)
    pending = db.execute("""SELECT rowid,item,tipo,fecha,revision FROM acciones
                            WHERE estado != 'confirmado' ORDER BY rowid""").fetchall()
    for row_id, *key in pending:
        with db:
            db.execute("""UPDATE acciones SET estado='incierto', intentos=intentos+1
                          WHERE rowid=?""", (row_id,))
        if cut == "antes_envio":
            os._exit(75)
        # El receptor simulado confirma también una clave ya aplicada.
        with db:
            db.execute("INSERT OR IGNORE INTO destino VALUES (?,?,?,?)", key)
        if cut == "sin_acuse":
            os._exit(75)
        with db:
            db.execute("UPDATE acciones SET estado='confirmado' WHERE rowid=?", (row_id,))
        if cut == "tras_acuse":
            os._exit(75)
    if cut == "antes_cursor":
        os._exit(75)
    if safe:
        with db:
            db.execute("""UPDATE progreso SET cursor=? WHERE id=1 AND cursor=?
                AND NOT EXISTS (SELECT 1 FROM acciones WHERE estado!='confirmado')""",
                (batch["nextSince"], batch["since"]))
        return "lote_confirmado"
    return "parcial"


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("lote", choices=["A", "fallo", "B", "estado"])
    parser.add_argument("--corte", choices=["antes_envio", "sin_acuse",
                                          "tras_acuse", "antes_cursor"])
    args = parser.parse_args()
    db = open_state()
    try:
        result = "consulta"
        if args.lote != "estado":
            batch = json.loads((FIXTURES / (args.lote + ".json")).read_text())
            result = consume(db, batch, args.corte)
        print(json.dumps(dict(resultado=result, **inspect(db))))
    finally:
        db.close()


if __name__ == "__main__":
    main()
