# blackboard-mcp-community

Esta adaptación de [blackboard-mcp](https://github.com/felipedias-ie/blackboard-mcp) reúne las novedades del día, permite consultar las reglas de una evaluación antes de empezar y añade acciones opcionales para mensajes y entregas.

> *¿Qué cambió desde mi última consulta y qué vence esta semana?*
>
> *¿Cuántos intentos tengo en el parcial? ¿Puedo volver a las preguntas anteriores?*

## Consultas académicas

El nuevo perfil `academic` está activo por defecto. Limita las consultas a herramientas específicas de Blackboard y deja desactivados los envíos y las entregas.

| Herramienta | Qué puedes consultar |
| --- | --- |
| `bb_daily_summary` | Vencimientos, calificaciones, avisos, mensajes y materiales en un solo resumen. Cada sección indica si los datos están actualizados. |
| `bb_check_assessment` | Tiempo disponible, límite de intentos y posibilidad de volver a preguntas anteriores, sin iniciar la evaluación. |
| `bb_get_full_message` | El texto completo de un mensaje ya leído dentro de una conversación. |
| `bb_health_status` | El estado de la sesión sin iniciar un nuevo acceso ni mostrar datos de la cuenta. |

## Acciones opcionales

> *Prepara una respuesta para mi profesor y muéstrame el borrador antes de enviarlo.*

Para habilitar estas funciones en el perfil académico, configura `BLACKBOARD_MCP_ACADEMIC_ACTIONS=1`.

- **Seguir conversaciones.** Guarda una fecha de recordatorio y consulta los hilos pendientes en el resumen diario. Abrir un mensaje nuevo puede marcarlo como leído.
- **Revisar mensajes y entregas.** Comprueba el destino y el contenido de un mensaje, una publicación en el foro o una tarea individual. Si adjuntas un PDF o DOCX, puedes revisar el archivo antes de confirmar o cancelar.
- **Consultar comprobantes.** Revisa el historial de acciones. Si el resultado es incierto, comprueba la entrega en Blackboard antes de repetirla.

El cliente MCP también puede confirmar acciones. Activa esta opción solo cuando puedas supervisar cada envío.

---

Proyecto original de [@felipedias-ie](https://github.com/felipedias-ie) y [colaboradores](https://github.com/felipedias-ie/blackboard-mcp/graphs/contributors) · [Licencia MIT](LICENSE)
