# Guía para contribuir

Usa Node.js 26 y pnpm 10.34.9. Instala con `pnpm install --frozen-lockfile --ignore-scripts`. Compila antes de comprobar tipos porque las pruebas importan `dist/`. Ejecuta `npm run build`, `npm run typecheck` y `npm run test:only` en un entorno desechable sin red, cuentas, llaveros, perfiles de navegador ni datos académicos reales.

Mantén el perfil académico restringido por defecto. Usa datos sintéticos y dominios de ejemplo. No incorpores historiales privados, archivos de despliegue particulares, credenciales, registros, adjuntos ni rutas locales. No pruebes envíos, entregas, autenticación ni acceso a servicios reales. Conserva la licencia y atribución originales. Actualiza el README y las pruebas cuando cambie el comportamiento.

## Git y Codex

1. Lee [el flujo de trabajo](CONTRIBUTING.md). Comprueba `git status -sb`, el destino de `origin` sin mostrar credenciales, `git worktree list` y `git fetch origin`. Reutiliza la rama de la tarea o crea `codex/<tarea>` desde `origin/main`. Si hay cambios ajenos o trabajo simultáneo usa un worktree hermano y un entorno propio.
2. Trabaja solo sobre el alcance pedido. Evita cambiar de rama con trabajo pendiente o guardar cambios de terceros en stash. Revisa archivos nuevos y metadatos de autor. Prepara rutas concretas y ejecuta pruebas, `git diff --cached --check` y `python3 .github/check_public.py` antes del commit. Detente ante datos privados.
3. Para tareas de implementación gestiona rama, commits, push normal a la rama y PR hacia `main`, salvo petición de trabajo local. Revisa contra `origin/main`. Incluye pruebas, riesgos y reversión en el PR. Verifica CI y Code Review para el último SHA. Evita duplicar revisiones automáticas. Informa de controles pendientes.
4. Espera la aprobación del usuario para fusionar. Nunca escribas directamente en `main`. Solicita autorización específica antes de eliminar trabajo, reescribir historial, modificar producción o desplegar. Una fusión no es un despliegue.

## Review guidelines

Prioriza fugas de sesión o datos académicos, cambios de identidad al renovar, escrituras no autorizadas, confirmaciones reutilizables, redirecciones inseguras y pérdida del punto de lectura. Comprueba que un cliente nuevo use la compilación local y que la CI no pueda acceder a secretos. Describe el impacto sin reproducir datos privados.
