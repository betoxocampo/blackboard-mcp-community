# Ensayo local de consumo y replay

Este ejemplo ensaya la recuperación de un consumidor después de un fallo, con lotes y un receptor inventados. No abre conexiones ni modifica Blackboard. **No es un cliente de `bb_daily_summary`.** El [servidor](../../src/tools/daily.ts) devuelve marcas ISO con zona horaria para `since`/`nextSince` y secciones con `{status, items, omitted}`. Si el resumen es parcial o no está disponible, `nextSince` es nulo. Este modelo usa enteros, listas de elementos fuera de `sections`, estados simplificados y una señal `complete` ficticia. El caso `fallo` incluye a propósito un cursor no fiable. No conectes la CLI a respuestas o cuentas reales.

Desde `examples/blackboard-aceptacion`, con Python 3.10 o posterior y SQLite de la biblioteca estándar, ejecuta la suite o inicia una secuencia manual en una carpeta nueva dentro del ejemplo. El corte simulado termina con el código 75: es intencional, continúa con `estado`.

```sh
python3 -B -m unittest -v test_consumidor
mkdir manual && cd manual
python3 -B ../consumidor.py A
python3 -B ../consumidor.py fallo
python3 -B ../consumidor.py B --corte sin_acuse
python3 -B ../consumidor.py estado
python3 -B ../consumidor.py B
```

Cada prueba crea y elimina su propia carpeta. La CLI conserva estado.sqlite en el directorio de ejecución. Cada fila de acciones muestra id de origen, tipo, fecha, revisión, estado e intentos. La identidad es (item.id, tipo). Cada combinación distinta de fecha y revisión es una versión de esa acción. Se supone que las fechas ya están normalizadas y que una versión idéntica nunca representa otro evento.

El cursor global ficticio empieza en 10. Solo se acepta el mismo since. Para avanzar se exige complete verdadero, nextSince entero creciente, ambas vistas presentes, secciones sanas y acuses persistidos para toda la cola. Los cortes salen con 75. Antes de enviar se guarda incierto. Tanto antes_envio como sin_acuse dejan esa incertidumbre, aunque solo el segundo ya produjo un efecto. El destino simulado deduplica por versión y vuelve a acusar el reintento. Tras tras_acuse el consumidor ya omite esa versión. El corte antes_cursor deja todos los acuses guardados con el cursor anterior.

## Resultados y límites

La suite comprueba seis escenarios y genera sus propios resultados. En la secuencia de ejemplo, A deja 3 efectos; el lote con una sección fallida añade un cuarto sin avanzar el cursor. Un corte sin acuse sobre B deja 5 efectos y cursor 10. Al completar B se esperan 6 efectos y cursor 20. Las trazas y la base generada son locales: no se distribuyen ni deben versionarse.

Un consumidor secuencial, con receptor y cola en tablas locales y transacciones separadas. Sin idempotencia o conciliación en el receptor real, un acuse perdido impide garantizar entrega única. No se evalúan concurrencia, fallos de disco, adquisición de datos ni integraciones. El avance solo refleja el lote ficticio. No acredita cobertura completa, G6 ni renovación real.
