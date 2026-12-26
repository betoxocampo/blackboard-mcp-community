# Blackboard MCP Community

Servidor MCP por stdio para estudiantes de Blackboard Learn Ultra. Reúne el trabajo de varios cursos, muestra la procedencia de cada consulta y mantiene las acciones desactivadas por defecto. Es una adaptación de [felipedias-ie/blackboard-mcp](https://github.com/felipedias-ie/blackboard-mcp) bajo la [licencia MIT original](LICENSE).

[English guide](guide/english.md) · [Instalación y reversión](guide/operacion.md) · [Catálogo](guide/catalog.md) · [54 consultas con ejemplos](guide/matrix.md) · [Cobertura y límites](guide/coverage.md) · [Resultados](guide/validation.md) · [Vista previa opcional para Notion](guide/notion.md)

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

## Instalación rápida desde el código

Usa Node.js 26 y pnpm 10.34.9. En una copia verificada de la rama candidata ejecuta los comandos siguientes.

```sh
pnpm install --frozen-lockfile --ignore-scripts
npm run build
node dist/cli.js install codex
```

El último comando muestra la configuración para la compilación local. Usa `node dist/cli.js install` para ver otros clientes. Inicia sesión **solo en tu equipo autorizado** con `node dist/cli.js auth login`. No pegues credenciales, grabaciones HAR ni archivos de sesión en un chat. El cliente inicia `node dist/cli.js serve`. No necesitas una aplicación OAuth para este modo. Usa el servicio únicamente cuando tu institución permita el acceso con la sesión del navegador.

## Elegir el catálogo

| Configuración | Herramientas |
|---|---:|
| Académico de lectura, predeterminado | 87 |
| Académico con `BLACKBOARD_MCP_ACADEMIC_ACTIONS=1` | 98 |
| Compatibilidad avanzada con `BLACKBOARD_MCP_PROFILE=standard` | 96 |
| Unión sin repetir nombres | 108 |

Para clientes pequeños, `BLACKBOARD_MCP_PACK=core` conserva el catálogo anterior de 33, 44 o 42 herramientas respectivamente. Un solo grupo añade nueve. Las opciones son `campus`, `planning`, `materials`, `marks`, `work` o `community`. El valor predeterminado es `all`. Los límites del cliente y las herramientas del servidor son independientes. Vuelve a descubrir el catálogo al cambiar de configuración.

Los informes nuevos devuelven datos estructurados y texto JSON. Comprueba `status`, `sources`, `gaps`, `observedAt`, `cache` y `nextOffset`. Las respuestas parciales mantienen evidencia útil. Solo una consulta correcta dentro de su alcance permite decir que no hubo coincidencias. Usa `refresh: true` para forzar una lectura reciente. Una consulta completa se puede reutilizar durante 15 segundos.

## Acciones y permisos

En el perfil académico no se exponen solicitudes genéricas ni acciones sobre exámenes. Los mensajes de un hilo sin leer requieren apertura expresa en el modo de acciones. Para mensajes, publicaciones y tareas individuales, muestra la vista previa exacta y pide aprobación en **otro turno** antes de `bb_confirm_action`. El servidor no puede autenticar por sí solo quién escribió un mensaje del chat. Mantén las acciones apagadas en automatizaciones sin supervisión.

El perfil `standard` conserva las herramientas avanzadas del original, incluidas las de evaluaciones. No lo uses para un asistente estudiantil ni habilites escrituras generales. El proyecto usa rutas internas de Ultra que pueden cambiar o estar restringidas. Ninguna prueba sintética certifica el acceso de una institución concreta.

Proyecto original de [@felipedias-ie](https://github.com/felipedias-ie) y [colaboradores](https://github.com/felipedias-ie/blackboard-mcp/graphs/contributors).
