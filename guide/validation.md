# Validación y notas de versión

## 0.7.1

- La terminal rechaza opciones desconocidas, repetidas o incompletas antes de tocar la sesión. `install generic` imprime JSON y `check --allow-writes` verifica el catálogo supervisado sin iniciar sesión.
- `auth status` y `bb_session_status` distinguen identidad verificada, duración no informada y expiración. Un permiso denegado o una sesión vencida invalida las respuestas guardadas en memoria. Se comprueba la cuenta de nuevo antes de devolver un informe pendiente.
- Se liberan las respuestas descartadas ante redirecciones y errores. En un 403 se inspeccionan los primeros 32 KiB para reconocer avisos de sesión caducada. Sin un indicio suficiente se informa de la denegación.
- Se simplificó el README y se comprobaron sus enlaces locales y comandos. Al actualizar desde 0.7.0 conserva la carpeta de estado. Si un script dependía de una opción ignorada, revisa la ayuda con `node dist/cli.js --help`.

En Debian 13 con Node 26.13.1, las 302 pruebas pasaron con y sin cobertura, sin omisiones. Sobre el JavaScript compilado se midieron 70,41 % de líneas, 77,49 % de ramas y 81,08 % de funciones. Pasaron compilación, tipos, lint, auditoría de dependencias, catálogo y prueba del paquete. Se comprobaron los ocho catálogos académicos con y sin acciones. Con el catálogo completo, un cliente MCP de prueba recibió 98 nombres únicos en modo supervisado, incluidos los informes nuevos, y pudo invocar el diagnóstico sin credenciales. El servidor conserva los recuentos de 0.7.0.

Las pruebas se hicieron con datos ficticios y sin acceso institucional. El listado de una conversación abierta puede diferir del de un cliente nuevo. La renovación real sigue requiriendo la [validación institucional G6](operacion.md#validación-institucional-pendiente).

## 0.7.0

La versión pública 0.7.0 incluye la selección de cuentas locales, entradas para clientes, una guía de túnel privado, comprobación sin credenciales, instalación bloqueada y distribución ZIP. Conserva los tres catálogos del candidato. Los resultados de rendimiento y cobertura de más abajo corresponden al candidato `2609de5`. La comparación usa los commits completos de las dos bases públicas con instalación independiente, compilación desde el código y perfiles temporales.

| Versión | Revisión | Lectura | Acciones | Standard | Unión |
|---|---|---:|---:|---:|---:|
| [Original 0.6.0](https://github.com/felipedias-ie/blackboard-mcp/commit/684f2094ce1fd14f32e4a18fec5925553bf49531) | 684f209 | Sin perfiles separados | — | 39 | 39 |
| [Community 0.6.0-community.1](https://github.com/betoxocampo/blackboard-mcp-community/commit/b077bc6089575554b8e42cf7da0af915830d2203) | b077bc6 | 33 | 44 | 42 | 54 |
| Community 0.7.0 | v0.7.0 | 87 | 98 | 96 | 108 |

Se midió el registro por stdio, con `initialize`, todas las páginas de `tools/list` y una llamada sin sesión. No se suman las apariciones en perfiles distintos. Los 54 informes nuevos tienen una pregunta, una transformación de datos, una entrada válida y una prueba de ausencia de permiso. El recuento mide operaciones invocables. La disponibilidad de la cuenta es otra medición. No se añadieron rutas de Blackboard para inflar el catálogo.

## Verificación de la distribución 0.7.0

En Debian 13 con Node 26 se ejecutaron **288 pruebas** sin fallos ni omisiones, también con cobertura. Sobre el JavaScript compilado se midieron 68,85 % de líneas, 77,00 % de ramas y 80,46 % de funciones. Pasaron compilación, tipos, Oxlint, auditoría de paquetes, catálogo y prueba del paquete. El ZIP se instaló en carpetas nuevas mediante pnpm y mediante npm con la caché de dependencias preparada. Se verificaron los perfiles generados con 87 y 98 herramientas y el catálogo reducido de 33. En un entorno sin red se probó la creación del perfil de túnel con el cliente completo oficial 0.0.23 y un identificador ficticio. Este ensayo no valida la conexión de una cuenta de ChatGPT.

Para reconstruir el archivo después de compilar una copia limpia del tag, ejecuta `python3 scripts/release.py out`. El generador incluye solo los archivos de distribución y las salidas de fuentes registradas. La CI extrae el ZIP en una carpeta temporal, verifica la suma SHA-256 y ejecuta el instalador y la prueba de catálogo reducido.

## Cambios revisados

| Área | Defecto o limitación de partida | Cambio y prueba |
|---|---|---|
| Sesión | Dos procesos podían renovar simultáneamente. Eliminar la cookie de trabajo antes de comparar permitía confundir una repetición con rotación | Exclusión SQLite liberada al cerrar el proceso, pausa tras desafío, comprobación del valor anterior y de la identidad antes de persistir. `renewal.test.ts` |
| Red | Los solicitantes que despertaban juntos podían rebasar el límite. Retry-After solo aceptaba segundos y alteraba la velocidad posterior | Cuatro lecturas simultáneas, nueve inicios por ventana móvil de 1080 ms, pausas por fecha o segundos y cancelación. Sin reintentos de mutaciones. `resilience.test.ts` |
| Exactitud | Un intento ilegible se contaba como enviado. Los errores de algunas fuentes se presentaban como listas vacías | Estado desconocido explícito, validación de propietario, campos de publicación y origen de errores. `submission.test.ts`, `todo.test.ts`, `daily.test.ts` |
| Resumen | La última ventana y el flujo retrasaban los lotes. Una ventana fallida perdía las demás. Una segunda página se descartaba | Superposición de lecturas independientes, ventanas parciales, continuidad acotada por desplazamiento y bloqueo del cursor incompleto. `daily.test.ts` |
| Caché | Repetir el informe volvía a recorrer todos los recursos | Hasta 32 entradas por cliente en memoria, separadas por sesión, cuenta, consulta y parámetros de curso. Se descartan al rotar, mutar o solicitar lectura nueva. Se comparten lecturas en curso sin propagar la cancelación de otro consumidor. `resilience.test.ts` |
| Acciones | Una respuesta perdida podía dejar una entrega sin referencia recuperable | Se conserva el intento verificado antes de la petición final y se reconcilia por lectura del comprobante. No se vuelve a enviar. `actions.test.ts` |
| Privacidad | Diagnósticos con identidad y orígenes, redirecciones con parámetros de la solicitud inicial, escritura genérica avanzada | Diagnósticos reducidos, alcance por origen, lecturas genéricas solo GET en standard, revisión de archivos y cuenta. `community.test.ts`, `resilience.test.ts` |
| Distribución | El lint repetía la comprobación de tipos y las pruebas stdio esperaban 2,5 segundos fijos | Oxlint, espera por respuesta con límite, prueba del paquete extraído y comprobación de catálogo y esquemas en CI |
| Dependencias | Hono 4.13.23 tenía una alerta baja en un adaptador Lambda | Lock actualizado a 4.13.28. El transporte probado es stdio. Auditoría sin alertas conocidas durante la revisión |

El módulo opcional de [vista previa para Notion](notion.md) acepta resúmenes de solo lectura en memoria. La prueba de integración usa el resultado del generador diario y comprueba que la vista previa no realiza consultas adicionales. Las simulaciones cubren reintentos, modificaciones humanas, ediciones simultáneas y datos ausentes.

## Medición de once cursos sintéticos

Linux x64, AMD A6-3400M, Node 26.13.1, pnpm 10.34.9. Se usó el mismo generador en las dos revisiones. Cada celda tiene 20 observaciones. Un cliente nuevo inicia cada pareja y repite el resumen inmediatamente. Se cuentan solicitudes externas simuladas, incluidas identidad, matrículas, tres ventanas de tareas, actividad y tres lotes de 44 lecturas en total. El calentamiento mantiene solo lo que cada versión conserva normalmente. Las cifras en MiB corresponden al máximo de RSS muestreado después de las llamadas en el mismo proceso. No equivalen a asignaciones por consulta.

| Latencia por petición | Estado | p50 anterior → nuevo, ms | p95 anterior → nuevo, ms | Solicitudes por consulta | RSS MiB | Errores |
|---|---|---:|---:|---:|---:|---:|
| 40 ms | Fría | 290.39 → 147.89 | 294.61 → 150.74 | 9 → 9 | 94.0 → 93.3 | 0 → 0 |
| 40 ms | Caliente | 241.67 → 0.72 | 245.55 → 0.88 | 8 → 0 | 94.0 → 93.4 | 0 → 0 |
| 220 ms | Fría | 913.28 → 683.94 | 915.05 → 685.05 | 9 → 9 | 94.9 → 94.0 | 0 → 0 |
| 220 ms | Caliente | 691.07 → 0.64 | 693.05 → 0.70 | 8 → 0 | 94.9 → 94.0 | 0 → 0 |

La tabla muestra la última ejecución completa. En una medición anterior del candidato, las medianas frías fueron 148,03 y 683,95 ms respectivamente. Se cronometró la construcción del resumen con cliente HTTP y respuestas sintéticas de latencia fija. Se excluyen arranque, llavero, persistencia real, transporte de chat, túnel, red institucional, variación del proveedor y tiempo de razonamiento del asistente. La respuesta caliente conserva la fecha observada de la instantánea. `refresh: true` evita reutilizarla. Una repetición después de vencer la caché requiere nuevas solicitudes. La lectura fría conserva el número de peticiones y mejora por ejecución concurrente.

## Reproducción

Prepara una copia limpia con Node 26 y pnpm 10.34.9. Instala con el lockfile y audita las dependencias antes de aislarla. Ejecuta el resto en un entorno desechable sin conexión externa, perfil de navegador, configuración, credenciales ni llaveros. En la prueba local se usaron un espacio de red separado, un directorio personal temporal y datos ficticios. La prueba del paquete extrae un `npm pack` nuevo y enlaza las dependencias instaladas con el lockfile. No contacta el registro.

```sh
pnpm install --frozen-lockfile --ignore-scripts
pnpm audit
npm run build
npm run typecheck
npm run lint
npm run test:only
npm run test:coverage
npm run catalog:check
npm run test:package
npm run benchmark
```

Para comparar, crea otro árbol con `git worktree add --detach ../student-base b077bc6`. Instala sus propias dependencias bloqueadas, compila y ejecuta desde esa raíz `node ../student-candidate/scripts/benchmark.mjs 20` apuntando al mismo script del candidato. Para repetir la medición de catálogo de una base, copia el script `scripts/catalog.mjs` dentro de esa copia desechable y ejecútalo allí con `--measure`. El generador usa el SDK instalado en ese árbol.

## Resultados y límites

- El original pasó 144 pruebas en serie. Una ejecución inicial concurrente con otros árboles falló en el tiempo de espera de la prueba de recursos. El fork de partida pasó 199 pruebas. La nueva prueba stdio espera todos los IDs esperados sin depender del tiempo fijo.
- El candidato pasó las 280 pruebas de la suite completa, sin omisiones. El núcleo tenía 273 pruebas antes del adaptador. Se añadieron seis pruebas del adaptador y otra de diagnósticos de red. La primera migración detectó una incompatibilidad con dos respuestas de prueba sin secciones y un filtro de filas. Se añadió una prueba negativa de respuesta malformada. La prueba heredada que esperaba éxito para un intento ilegible ahora exige incertidumbre y conserva la referencia. El contrato también distingue la adopción de otro inicio de sesión de la renovación verificada y un 404 de una página válida sin intentos.
- La cobertura medida con Node sobre JavaScript compilado incluye CLI, inicio de sesión, navegadores y componentes de compatibilidad. Se midió un 67,72 % de líneas, un 76,98 % de ramas y un 80,14 % de funciones. La validación del paquete, realizada aparte, comprueba los catálogos de 87, 33 y 42 herramientas y llamadas positivas y parciales. En el laboratorio se simularon 403, 429, 5xx, caída de conexión, respuesta perdida, múltiples clientes, reinicio, MFA, aislamiento, cambio de hora y archivos de 24 MiB. No se ejecutaron acciones reales.
- G6 sigue pendiente. Los ensayos sintéticos no acreditan una renovación del proveedor, visibilidad de todos los campos, aceptación de escrituras ni conectividad desde una instalación remota. Consulta [el protocolo autorizado](operacion.md).
