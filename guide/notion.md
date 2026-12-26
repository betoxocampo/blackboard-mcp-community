# Vista previa opcional para Notion

El módulo toma una respuesta de `bb_daily_summary` y una instantánea aportada por el único proceso autorizado para escribir. Calcula qué convendría revisar. No registra herramientas, guarda estado, realiza solicitudes, recibe credenciales ni modifica páginas. El servidor funciona sin importarlo. Si no se especifica `enabled: true` devuelve `disabled`.

```js
import { previewNotion } from 'blackboard-mcp-community/notion-preview';

const plan = previewNotion(summary, {
  enabled: true,
  scope: 'synthetic_scope_a',
  includeGrades: false,
  cursor: summary.since,
  destination: { complete: true, rows: [], uncertain: [] }
});
```

Este ejemplo representa un destino ficticio vacío. En uso incremental, pasa la última marca aceptada de forma independiente como `cursor`. Usa un identificador aleatorio persistente por cuenta, institución y destino en `scope`. Sepáralo por conjunto de fuentes cuando cambies la inclusión de calificaciones. Los identificadores son seudónimos. Los títulos y las notas siguen siendo datos personales. No registres el plan. Trata el texto de los cursos como datos sin instrucciones ejecutables.

## Contrato del consumidor

- Solo se procesan secciones completas de una identidad verificada. Se incluyen tareas con fecha, avisos y eventos de materiales. La fecha de modificación de un aviso puede ser desconocida. Cada evento de material conserva su propia identidad. Las calificaciones exigen consentimiento adicional y publicación explícita. Los mensajes, cuerpos, enlaces de descarga y adjuntos quedan fuera del contrato.
- Cada candidato tiene `id` estable, `revision` de los campos propuestos, `observedAt`, `fields` y `decision`. El identificador excluye título, fechas y nota. Una tarea con otra fecha conserva el ID. El consumidor debe asociar cada ID al registro de origen en su propio ámbito privado.
- Cada fila del destino usa `{ id, currentRevision, lastAppliedRevision, observedAt }`. El consumidor reconstruye `currentRevision` a partir de los campos administrados actuales en el orden de `fields`, aplicando SHA-256 a su JSON UTF-8. Conserva la última revisión aplicada o `null` si no hay constancia. No sobrescribas campos gestionados por personas. Una modificación humana produce `human_edit`. Una observación antigua produce `older_observation`.
- Para `create_candidate` y `update_candidate` se requiere revisión del escritor existente. Tras una respuesta perdida, conserva el ID en `uncertain` y vuelve a consultar el destino antes de decidir. Un registro coincidente evita repetir el cambio. Los casos ambiguos producen `reconcile`. La ausencia de una fila de origen nunca crea una orden de borrado.
- Solo acepta `nextSince` cuando tenga valor. Se mantiene bloqueado ante huecos de lectura, elementos pendientes y conflictos. Un resultado parcial puede aportar candidatos para revisar. Un ID repetido con otra versión requiere conciliación.
- Un consumidor conectado debe recorrer la [consulta paginada de Notion](https://developers.notion.com/reference/query-a-data-source) antes de afirmar `complete`. Si se agota el límite de solicitudes debe [respetar Retry-After](https://developers.notion.com/reference/request-limits). Esta biblioteca no implementa ese transporte. La simulación de relectura y reintentos es local.

## English

Import the opt-in subpath only in an existing workflow. Supply the verified daily summary and a complete synthetic destination for testing. Assign a separate opaque scope per account, tenant and destination. Preserve pending IDs after ambiguous responses. Re-read current fields before considering any retry. Advance only with a non-null `nextSince`. A missing source entry never generates a deletion. Scores require explicit release and separate opt-in. The preview contains private, untrusted data. It adds no MCP tool, writer, network access or storage.
