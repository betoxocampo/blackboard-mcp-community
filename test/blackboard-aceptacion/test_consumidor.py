import json
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest

ROOT = Path(__file__).resolve().parent


class Replay(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory(dir=ROOT)
        self.addCleanup(folder.cleanup)
        self.folder = folder.name

    def cli(self, lote="estado", corte=None):
        cmd = [sys.executable, "-B", ROOT / "consumidor.py", lote]
        if corte:
            cmd.extend(["--corte", corte])
        result = subprocess.run(cmd, cwd=self.folder, capture_output=True, text=True)
        self.assertEqual(result.returncode, 75 if corte else 0, result.stderr)
        return self.cli() if corte else json.loads(result.stdout)

    def test_parcial_entre_vistas_y_reinicios(self):
        a = self.cli("A")
        self.assertEqual((a["resultado"], a["cursor"], a["efectos"]), ("parcial", 10, 3))
        self.assertEqual({r[1] for r in a["acciones"] if r[0]=="luna"},
                         {"recordar", "revisar"})
        self.assertEqual(self.cli("A"), a)

    def test_seccion_fallida_con_cursor_propuesto(self):
        f = self.cli("fallo")
        self.assertEqual((f["resultado"], f["cursor"], f["efectos"]), ("parcial", 10, 1))
        self.assertEqual(f["acciones"][0], ["nube","revisar","2040-05-14",1,"confirmado",1])

    def test_solapamiento_fecha_y_revision(self):
        self.cli("A")
        self.cli("fallo")
        b = self.cli("B")
        self.assertEqual((b["cursor"], b["efectos"], len(b["acciones"])), (20, 6, 6))
        self.assertEqual([r[2] for r in b["acciones"] if r[0]=="sol"],
                         ["2040-05-12","2040-05-13"])
        self.assertEqual([r[3] for r in b["acciones"] if r[0]=="nube"], [1,2])
        self.assertTrue(all(r[4:] == ["confirmado",1] for r in b["acciones"]))
        for old in ("B","A"):
            replay = self.cli(old)
            self.assertEqual(replay, dict(b, resultado="fuera_de_secuencia"))

    def test_acuse_perdido_cortes_repetidos_y_replay(self):
        for attempt in (1,2):
            s = self.cli("B", "sin_acuse")
            self.assertEqual((s["cursor"], s["efectos"]), (10,1))
            self.assertEqual(s["acciones"][0][4:], ["incierto",attempt])
            self.assertEqual([r[4] for r in s["acciones"][1:]], ["pendiente"]*3)
        s = self.cli("B", "tras_acuse")
        self.assertEqual(s["acciones"][0][4:], ["confirmado",3])
        self.assertEqual((s["cursor"], s["efectos"]), (10,1))
        b = self.cli("B")
        self.assertEqual((b["cursor"], b["efectos"]), (20,4))
        self.assertEqual(b["acciones"][0][4:], ["confirmado",3])

    def test_incierto_sin_efecto_y_cola_de_lote_anterior(self):
        s = self.cli("A", "antes_envio")
        self.assertEqual((s["acciones"][0][4], s["efectos"]), ("incierto",0))
        b = self.cli("B")
        self.assertEqual((b["cursor"], b["efectos"]), (20,5))
        self.assertEqual(b["acciones"][0][4:], ["confirmado",2])
        self.assertIn(["sol","revisar","2040-05-12",1,"confirmado",1], b["acciones"])

    def test_acuses_durables_antes_del_cursor(self):
        s = self.cli("B", "antes_cursor")
        self.assertEqual((s["cursor"], s["efectos"]), (10,4))
        self.assertTrue(all(r[4:] == ["confirmado",1] for r in s["acciones"]))
        self.assertEqual(self.cli("B"), dict(s, cursor=20, resultado="lote_confirmado"))
