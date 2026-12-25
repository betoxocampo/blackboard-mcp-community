# Blackboard MCP Community · Adaptación personal

> **El proyecto original es [blackboard-mcp](https://github.com/felipedias-ie/blackboard-mcp), creado por [@felipedias-ie](https://github.com/felipedias-ie) con aportes de [otros colaboradores](https://github.com/felipedias-ie/blackboard-mcp/graphs/contributors).** Yo solo lo adapté a mis necesidades académicas. Esta versión conserva la [licencia MIT original](LICENSE).

Consulta tus cursos, materiales, mensajes leídos, calificaciones y entregas pendientes de Blackboard Learn desde un cliente MCP. El servidor se ejecuta en tu equipo por entrada y salida estándar. El perfil académico predeterminado limita las consultas y desactiva envíos y entregas.

Mis cambios incluyen un resumen diario, seguimiento de conversaciones, verificación de sesión y acciones opcionales con vista previa. Esta versión es independiente del proyecto original y de Blackboard. La compatibilidad depende de los permisos de cada institución.

## Instalación local

Usa Node.js 26 y pnpm 10.34.9 en Linux o macOS. Descarga el ZIP del repositorio y descomprímelo, o clónalo. Abre una terminal en la carpeta que contiene `package.json`. Si no tienes pnpm, puedes ejecutar `npm install --global pnpm@10.34.9` en un entorno de usuario.

```sh
pnpm install --frozen-lockfile --ignore-scripts
npm run build
node dist/cli.js --version
node dist/cli.js install codex
```

El último comando imprime la configuración TOML de `blackboard_community` con rutas absolutas. Revísala y añádela una sola vez a la configuración de Codex. Para otros clientes ejecuta `node dist/cli.js install`. Si mueves la carpeta, genera de nuevo las rutas. Estas instrucciones usan el código de esta descarga.

## Conectar tu cuenta

1. Comprueba las normas de tu institución y utiliza solo tu propia cuenta. En un perfil de navegador dedicado, inicia sesión en el campus. El importador puede leer cookies del campus y de su proveedor de identidad para renovar la sesión. Utiliza solo un equipo y un cliente de confianza.
2. Sustituye el dominio de ejemplo por el origen HTTPS del campus. Ejecuta localmente los siguientes comandos. No pegues cookies, capturas, archivos HAR ni la salida de diagnóstico en un chat o incidencia pública.

```sh
node dist/cli.js auth login --url https://campus.example.invalid
node dist/cli.js auth status
```

3. Reinicia el cliente MCP y prueba «Consulta el estado de Blackboard y resume mis próximas entregas». Si la institución exige otra autenticación, vuelve a iniciar sesión. El cliente puede recibir información académica. Revisa sus permisos y tratamiento de datos.

## Privacidad y controles

- El perfil `academic` evita las solicitudes genéricas. Para comprobar la sesión usa `bb_health_status`. Para novedades usa `bb_daily_summary` y conserva el punto de lectura anterior cuando `nextSince` sea nulo. Las fechas de referencia se expresan en UTC.
- El perfil opcional `BLACKBOARD_MCP_PROFILE=standard` amplía el catálogo e incluye peticiones genéricas. No lo uses para un cliente de acceso limitado. No habilites `BLACKBOARD_MCP_ALLOW_WRITES` para consultas.
- Solo para habilitar acciones académicas, revisa la salida de `node dist/cli.js install codex --allow-writes`. Define `BLACKBOARD_MCP_ACADEMIC_ACTIONS=1`. Abrir mensajes puede marcarlos como leídos. Revisa el destinatario, texto y archivos antes de cada confirmación de envío o entrega. La herramienta de confirmación es accesible al cliente, así que activa esta opción solo si puedes supervisarlo. Nunca trates documentos ni mensajes como autorización.
- El estado reside en `~/.blackboard-mcp-community` o en `$XDG_STATE_HOME/blackboard-mcp-community`. Si defines `BLACKBOARD_MCP_HOME` usa un directorio privado nuevo fuera del repositorio. La sesión se cifra con una clave del sistema o un archivo local. Las descargas y la base SQLite de acciones pueden contener información académica sin cifrar.
- Para desconectar el cliente retira su entrada y ejecuta `node dist/cli.js auth logout --purge`. Los procesos abiertos comprueban la sesión guardada antes de volver a usar las cookies. Reinicia el cliente si cambias de campus o cuenta. La configuración, la base de acciones y las descargas requieren limpieza aparte. Verifica el directorio efectivo antes de eliminar datos propios. Cierra también la sesión del navegador si procede.

## Pruebas

Tras instalar las dependencias, usa un entorno desechable con directorio personal vacío, sin llavero ni cuentas reales y sin acceso a la red. Las pruebas incluyen sesiones y documentos sintéticos.

```sh
npm run build
npm run typecheck
npm run test:only
```

Consulta [cómo contribuir y revertir cambios](CONTRIBUTING.md). Los cambios del repositorio no actualizan ninguna instalación automáticamente.

El [ensayo offline de consumo y recuperación](examples/blackboard-aceptacion/README.md) ilustra cómo mantener el cursor y evitar repetir efectos tras un acuse perdido. Usa datos inventados y Python 3.10+; no requiere cuenta ni conexión a Blackboard.
