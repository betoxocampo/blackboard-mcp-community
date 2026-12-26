# Blackboard MCP Community

Servidor MCP por stdio para estudiantes de Blackboard Learn Ultra. Reúne el trabajo de varios cursos, muestra la procedencia de cada consulta y mantiene las acciones desactivadas por defecto. Es una adaptación de [felipedias-ie/blackboard-mcp](https://github.com/felipedias-ie/blackboard-mcp) bajo la [licencia MIT original](LICENSE).

[English guide](guide/english.md) · [Instalación y reversión](guide/operacion.md) · [Catálogo](guide/catalog.md) · [54 consultas con ejemplos](guide/matrix.md) · [Cobertura y límites](guide/coverage.md) · [Resultados](guide/validation.md) · [Vista previa opcional para Notion](guide/notion.md)

[**Descargar 0.7.0**](https://github.com/betoxocampo/blackboard-mcp-community/releases/tag/v0.7.0) · [Instalar en tu equipo](#instalar-en-tu-equipo) · [Conectar ChatGPT](guide/chatgpt.md)

## Qué preguntar

| Pregunta | Ruta recomendada |
| --- | --- |
| ¿Qué cambió desde ayer y qué falta por verificar? | `bb_daily_summary` con la última marca completa en `since` |
| ¿Qué vence mientras estoy en clase? | `bb_deadline_during_event` y `bb_local_agenda` |
| ¿Dónde está el temario y qué archivos se repiten? | `bb_syllabus_locator` y `bb_duplicate_resources` |
| ¿Se entregó o solo quedó como borrador? | `bb_submission_ledger` y `bb_receipt_lookup` |
| ¿Qué comentarios mencionan las fuentes de mi ensayo? | `bb_feedback_search` |
| ¿Qué nota publicó el curso y qué valores cambiaron? | `bb_published_total` y `bb_grade_changes` |
| ¿Es posible retroceder en la evaluación? | `bb_check_assessment` sin abrir un intento |
| ¿El curso me deja ver la asistencia? | `bb_course_access` y `bb_attendance_trend` |

## Instalar en tu equipo

1. Descarga [**Blackboard MCP Community 0.7.0 para estudiantes**](https://github.com/betoxocampo/blackboard-mcp-community/releases/download/v0.7.0/blackboard-mcp-community-0.7.0.zip). Puedes verificar el archivo con [SHA256SUMS](https://github.com/betoxocampo/blackboard-mcp-community/releases/download/v0.7.0/SHA256SUMS). En Debian guarda ambos archivos en la misma carpeta y ejecuta `sha256sum -c SHA256SUMS`.
2. Instala [Node.js 26 con npm](https://nodejs.org/). Descomprime el ZIP en una carpeta privada permanente. Abre una terminal dentro de la carpeta que contiene `setup.mjs`.
3. Ejecuta `node setup.mjs`. Descarga las dependencias bloqueadas, sin ejecutar sus scripts, y comprueba el protocolo con datos temporales. La prueba no abre tu navegador ni consulta tu cuenta. Si descargaste el código fuente, también compila el proyecto.
4. Inicia sesión en Blackboard desde tu navegador habitual y completa los controles de tu universidad. Sustituye el dominio de ejemplo por el origen HTTPS de tu campus. Ejecuta los siguientes comandos en el equipo autorizado.

```sh
node dist/cli.js auth login --account campus --url https://your-campus.example.edu
node dist/cli.js auth status --account campus
```

5. Elige el comando de tu asistente. Imprime una configuración para revisar. No modifica tus aplicaciones automáticamente.

| Cliente | Comando |
|---|---|
| ChatGPT con acceso a Secure MCP Tunnel | `node dist/cli.js install chatgpt --account campus` · [Configuración del túnel](guide/chatgpt.md) |
| Codex | `node dist/cli.js install codex --account campus` |
| Claude Desktop | `node dist/cli.js install claude-desktop --account campus` |
| Claude Code | `node dist/cli.js install claude-code --account campus` |
| Cursor, VS Code, Windsurf o Zed | Sustituye el cliente por `cursor`, `vscode`, `windsurf` o `zed` |
| Otro cliente compatible con MCP por stdio | `node dist/cli.js install generic --account campus` |

Mantén el mismo nombre de cuenta en cada comando. Puedes cambiar `campus` por otro nombre local al añadir una segunda cuenta. Para comprobar solo la instalación vuelve a ejecutar `node dist/cli.js check`. Para cerrar sesión usa `node dist/cli.js auth logout --account campus`.

**Comparte el enlace de descarga.** Cada estudiante debe instalar su copia y usar su propio usuario del sistema, sesión, asistente y túnel. El servidor atiende a una sola cuenta por proceso. No compartas el servidor activo, el directorio de estado, la salida de configuración, cookies ni grabaciones HAR. Confirma que tu universidad permite este acceso y que puedes enviar los datos consultados al proveedor de IA elegido.

## Elegir el catálogo

| Configuración | Herramientas |
|---|---:|
| Académico de lectura, predeterminado | 87 |
| Académico con `BLACKBOARD_MCP_ACADEMIC_ACTIONS=1` | 98 |
| Compatibilidad avanzada con `BLACKBOARD_MCP_PROFILE=standard` | 96 |
| Unión sin repetir nombres | 108 |

Para activar acciones supervisadas, genera la entrada con `--allow-writes` y revisa los permisos antes de usarla. Las entradas generadas fijan los permisos del perfil académico. Para clientes pequeños, `BLACKBOARD_MCP_PACK=core` conserva el catálogo anterior de 33, 44 o 42 herramientas respectivamente. Un solo grupo añade nueve. Las opciones son `campus`, `planning`, `materials`, `marks`, `work` o `community`. El valor predeterminado es `all`. Los límites del cliente y las herramientas del servidor son independientes. Vuelve a descubrir el catálogo al cambiar de configuración.

Los informes nuevos devuelven datos estructurados y texto JSON. Comprueba `status`, `sources`, `gaps`, `observedAt`, `cache` y `nextOffset`. Las respuestas parciales mantienen evidencia útil. Solo una consulta correcta dentro de su alcance permite decir que no hubo coincidencias. Usa `refresh: true` para forzar una lectura reciente. Una consulta completa se puede reutilizar durante 15 segundos.

## Acciones y permisos

En el perfil académico no se exponen solicitudes genéricas ni acciones sobre exámenes. Los mensajes de un hilo sin leer requieren apertura expresa en el modo de acciones. Para mensajes, publicaciones y tareas individuales, muestra la vista previa exacta y pide aprobación en **otro turno** antes de `bb_confirm_action`. El servidor no puede autenticar por sí solo quién escribió un mensaje del chat. Mantén las acciones apagadas en automatizaciones sin supervisión.

El perfil `standard` conserva las herramientas avanzadas del original, incluidas las de evaluaciones. No lo uses para un asistente estudiantil ni habilites escrituras generales. El proyecto usa rutas internas de Ultra que pueden cambiar o estar restringidas. Ninguna prueba sintética certifica el acceso de una institución concreta.

Proyecto original de [@felipedias-ie](https://github.com/felipedias-ie) y [colaboradores](https://github.com/felipedias-ie/blackboard-mcp/graphs/contributors).
