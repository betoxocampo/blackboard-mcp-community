# Preguntas y evidencia

Se requiere la cuenta del estudiante y permiso de lectura en cada fuente. Los ejemplos usan datos ficticios.
Cada fila se ejecuta con éxito y con acceso denegado en test/reports.test.ts mediante tools/call.
El campo sources devuelve la hora, el estado y los errores de cada lectura. Los límites aparecen en gaps.

| Grupo | Pregunta | Fuente y permiso de lectura | Herramienta | Argumentos de ejemplo |
|---|---|---|---|---|
| campus | ¿Qué cursé en cada periodo? | memberships + terms | bb_term_history | {} |
| campus | ¿Qué inscripciones cambiaron desde el lunes? | memberships | bb_enrollment_changes | {"since":"2026-03-01T00:00:00Z"} |
| campus | ¿En qué se diferencian dos secciones? | courses | bb_course_comparison | {"left":"_1_1","right":"_2_1"} |
| campus | ¿Qué profesores comparten mis materias? | instructional roster | bb_teaching_directory | {"courses":["_1_1","_2_1"]} |
| campus | ¿A qué grupos aún puedo solicitar ingreso? | groups + sign-up sheets | bb_signup_windows | {"courseId":"_1_1","at":"2026-03-01T00:00:00Z"} |
| campus | ¿Cuáles son mis equipos y puedo cambiarme? | own group memberships | bb_team_commitments | {"courses":["_1_1","_2_1"]} |
| campus | ¿Qué secciones se pueden consultar realmente? | first pages of five course resources | bb_course_access | {"courseId":"_1_1"} |
| campus | ¿Cómo cambió mi asistencia entre dos periodos? | own attendance | bb_attendance_trend | {"courseId":"_1_1","cutoff":"2026-03-01T00:00:00Z"} |
| campus | ¿En qué cursos llevo tiempo sin entrar y hubo cambios? | membership last access + course activity | bb_return_to_study | {"days":7} |
| planning | ¿Qué clases y entregas tengo en mi zona horaria? | calendar + to-do | bb_local_agenda | {"since":"2026-03-01T00:00:00Z","until":"2026-03-08T00:00:00Z","zone":"America/Mexico_City"} |
| planning | ¿Qué eventos se traslapan? | calendar intervals | bb_schedule_conflicts | {"since":"2026-03-01T00:00:00Z","until":"2026-03-08T00:00:00Z"} |
| planning | ¿Cuándo tengo 45 minutos libres para estudiar? | calendar union | bb_study_windows | {"since":"2026-03-01T00:00:00Z","until":"2026-03-08T00:00:00Z","minutes":45} |
| planning | ¿Qué entregas vencen muy cerca una de otra? | student to-do | bb_deadline_clusters | {"since":"2026-03-01T00:00:00Z","until":"2026-03-08T00:00:00Z","hours":24} |
| planning | ¿Qué vence mientras estoy en otra actividad? | to-do + calendar | bb_deadline_during_event | {"since":"2026-03-01T00:00:00Z","until":"2026-03-08T00:00:00Z"} |
| planning | ¿En qué semana se concentra la carga por materia? | student to-do | bb_weekly_load | {"since":"2026-03-01T00:00:00Z","until":"2026-03-08T00:00:00Z","zone":"UTC"} |
| planning | ¿Difieren las fechas del curso y mis vencimientos? | student to-do + columns | bb_date_discrepancies | {"courseId":"_1_1","since":"2026-03-01T00:00:00Z","until":"2026-03-08T00:00:00Z"} |
| planning | ¿Hay adaptaciones de fecha o tiempo registradas para mí? | own membership + gradebook exceptions | bb_my_exceptions | {"courseId":"_1_1"} |
| planning | ¿Reprogramaron mi clase respecto a la agenda guardada? | calendar + supplied prior starts | bb_event_changes | {"since":"2026-03-01T00:00:00Z","until":"2026-03-08T00:00:00Z","previous":[{"id":"_8_1","start":"2026-03-01T00:00:00Z"}]} |
| materials | ¿Dónde está el temario y qué documento lo menciona? | content tree + document names | bb_syllabus_locator | {"courseId":"_1_1"} |
| materials | ¿Cómo voy en cada módulo según los estados visibles? | module children + content state | bb_module_progress | {"courseId":"_1_1"} |
| materials | ¿Qué materiales cambiaron aunque no salgan en novedades? | content modification timestamps | bb_material_revisions | {"courseId":"_1_1","since":"2026-03-01T00:00:00Z"} |
| materials | ¿En qué orden llego a este recurso? | content hierarchy + sequence flags | bb_learning_path | {"courseId":"_1_1","contentId":"_4_1"} |
| materials | ¿Qué adjuntos hay en estos elementos y cuánto ocupan? | content attachments | bb_attachment_manifest | {"courseId":"_1_1","contentIds":["_4_1"]} |
| materials | ¿Qué recursos externos cita el módulo y dónde? | visible instructions and rich text | bb_reference_index | {"courseId":"_1_1"} |
| materials | ¿Dónde publicaron archivos con el mismo nombre? | nested file metadata | bb_duplicate_resources | {"courseId":"_1_1"} |
| materials | ¿Cuánto espacio reservar para descargar el módulo? | embedded file metadata | bb_offline_budget | {"courseId":"_1_1"} |
| materials | ¿En qué módulos aparece cada tema de mi examen? | titles + descriptions + instructions | bb_topic_map | {"courseId":"_1_1","topics":["energía","laboratorio"]} |
| marks | ¿Qué actividades tienen rúbrica y qué criterios son visibles? | column rubric associations | bb_rubric_index | {"courseId":"_1_1"} |
| marks | ¿Cómo se convierte una puntuación en letra en esta actividad? | column + grading schema | bb_grading_scale | {"courseId":"_1_1","columnId":"_6_1"} |
| marks | ¿Cuántos puntos llevo en cada categoría? | own grades + category metadata | bb_category_points | {"courseId":"_1_1"} |
| marks | ¿Qué muestra la columna final de Blackboard? | final column + own column grade | bb_published_total | {"courseId":"_1_1"} |
| marks | ¿Qué notas cambiaron respecto a mis valores anteriores? | own grades + supplied snapshot | bb_grade_changes | {"courseId":"_1_1","previous":[{"columnId":"_6_1","points":7}]} |
| marks | ¿Dónde me faltaron más puntos para mi meta personal? | visible graded items | bb_point_gaps | {"courseId":"_1_1","target":90} |
| marks | ¿Qué parte del libro tiene puntuaciones consultables? | scorable columns + own grades | bb_grade_coverage | {"courseId":"_1_1"} |
| marks | ¿Qué notas muestran una revisión manual desde ayer? | grade override timestamps | bb_grading_revisions | {"courseId":"_1_1","since":"2026-03-01T00:00:00Z"} |
| marks | ¿Cómo me va en la práctica frente a los demás trabajos? | formative flag + own scored items | bb_practice_comparison | {"courseId":"_1_1"} |
| work | ¿Qué envíos y borradores constan para estas actividades? | own column grades + attempt history + attempt detail | bb_submission_ledger | {"courseId":"_1_1","columnIds":["_6_1"]} |
| work | ¿A qué actividad corresponde mi comprobante? | own attempt receipts | bb_receipt_lookup | {"courseId":"_1_1","columnIds":["_6_1"],"receipt":"sample-receipt"} |
| work | ¿Se registró mi archivo con el tamaño correcto? | own attempt attachment metadata | bb_submission_file_check | {"courseId":"_1_1","columnId":"_6_1","filename":"Lab.pdf","bytes":2048} |
| work | ¿Qué cambió entre mis intentos? | own attempt history + attachment metadata | bb_attempt_comparison | {"courseId":"_1_1","columnId":"_6_1"} |
| work | ¿En cuáles entregas me pidieron revisar las fuentes? | own feedbackToUser | bb_feedback_search | {"courseId":"_1_1","columnIds":["_6_1"],"query":"fuentes"} |
| work | ¿Qué reglas cambian entre estas evaluaciones? | content deployment settings | bb_assessment_comparison | {"courseId":"_1_1","contentIds":["_4_1","_5_1"]} |
| work | ¿Qué entregas siguen esperando calificación y desde cuándo? | own grades + submitted attempts | bb_grading_queue | {"courseId":"_1_1","columnIds":["_6_1"]} |
| work | ¿Cuáles de mis tareas indican revisión de originalidad? | submission services per column | bb_originality_policies | {"courseId":"_1_1","columnIds":["_6_1"]} |
| work | ¿Qué trabajos merecen revisión antes de dar por cerrado el curso? | activity columns + own records + attempt evidence | bb_work_review | {"courseId":"_1_1"} |
| community | ¿Dónde se discutió esta palabra en los foros? | visible top-level forum posts | bb_forum_search | {"courseId":"_1_1","forums":["_7_1"],"query":"Lab"} |
| community | ¿En cuáles hilos he participado? | non-anonymous own posts + direct replies | bb_forum_participation | {"courseId":"_1_1","forumId":"_7_1"} |
| community | ¿Qué temas siguen sin respuesta y desde cuándo? | post reply counts | bb_discussion_openings | {"courseId":"_1_1","forumId":"_7_1"} |
| community | ¿Qué respuestas o ediciones llegaron desde mi revisión del foro? | forum starters + direct replies | bb_thread_activity | {"courseId":"_1_1","forumId":"_7_1","since":"2026-03-01T00:00:00Z"} |
| community | ¿Qué avisos se editaron después de publicados? | announcement creation and modification times | bb_notice_revisions | {"courseId":"_1_1","since":"2026-03-01T00:00:00Z"} |
| community | ¿Cuáles avisos dejarán de estar visibles pronto? | announcement availability restrictions | bb_expiring_notices | {"courseId":"_1_1","since":"2026-03-01T00:00:00Z","until":"2026-03-08T00:00:00Z"} |
| community | ¿De qué antigüedad son mis hilos con mensajes pendientes? | conversation counters + thread timestamps | bb_inbox_age | {"courseId":"_1_1"} |
| community | ¿La indicación estaba en un mensaje, un aviso o el material? | notice bodies + thread previews + content text | bb_channel_search | {"courseId":"_1_1","query":"Lab"} |
| community | ¿Para qué cursos hay evidencia reciente en el flujo de actividad? | course memberships + stream providers | bb_activity_coverage | {"since":"2026-03-01T00:00:00Z"} |
