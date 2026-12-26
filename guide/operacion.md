# Instalación, actualización y recuperación

## Instalar en paralelo

Mantén el cliente actual y su configuración hasta terminar la comprobación. Usa un directorio nuevo, Node.js 26 y pnpm 10.34.9. El árbol incluye el lockfile. No hace falta instalar el servidor globalmente.

```sh
git clone --branch codex/student-resilience https://github.com/betoxocampo/blackboard-mcp-community.git student-candidate
cd student-candidate
git rev-parse HEAD
npm install --global --ignore-scripts pnpm@10.34.9
pnpm install --frozen-lockfile --ignore-scripts
npm run build
npm run catalog:check
npm run test:package
node dist/cli.js install codex
```

Verifica el SHA revisado antes de iniciar el candidato. El comando de instalación imprime la entrada `blackboard_community` con el ejecutable y la ruta absoluta de esta compilación. Para probar sin reemplazar una entrada existente utiliza un cliente desechable separado. Conserva las rutas que genere tu máquina. No compartas su salida.

## Configurar la cuenta

- Reserva una carpeta local privada de modo 0700 para `BLACKBOARD_MCP_HOME` y úsala tanto en el terminal como en el entorno del cliente. Separa cuentas, instituciones y laboratorios. No compartas una sesión con otro usuario del sistema.
- Define `BLACKBOARD_URL` con el origen HTTPS del campus si el navegador tiene varias instituciones. El servidor no necesita acceso al navegador durante las consultas normales.
- Ejecuta `node dist/cli.js auth login` únicamente cuando autorices la importación y la comprobación de sesión. Si el proveedor pide interacción, termina el acceso en el navegador. Una sesión importada sin material del proveedor puede requerir otra importación al caducar.
- Ejecuta `node dist/cli.js auth status` para consultar la identidad y la vigencia. `node dist/cli.js auth refresh` solicita una renovación real al proveedor. Resérvalo para una comprobación autorizada.
- Usa `BLACKBOARD_MCP_PROFILE=academic`. Deja sin definir las variables de escritura. Para limitar el número de herramientas, elige un solo grupo o `core`. Un grupo en lectura ofrece 42 herramientas. Con acciones son 53. Si el cliente solo admite 50, utiliza el núcleo de acciones de 44 o un grupo de lectura de 42.
- La sesión cifrada se guarda con clave del llavero o un archivo local de modo 0600. Esa alternativa depende de la protección de la cuenta local. Las descargas y la base SQLite de acciones contienen información privada y no tienen cifrado independiente. Protege el volumen y excluye el estado de sincronizaciones, Git y copias compartidas.
- Documentos preparados de hasta 24 MiB, diez a la vez, con caducidad de una hora. Una vista previa dura como máximo 15 minutos. La limpieza de datos vencidos se hace al volver a acceder a la base. El historial confirmado se conserva 90 días. Las operaciones inciertas conservan referencias mínimas bloqueantes. Los seguimientos y las descargas permanecen hasta su gestión local.
- Con `BLACKBOARD_MCP_MAX_DOWNLOAD_BYTES` puedes bajar el límite de descarga de 100 MiB. El servidor valida el tamaño declarado y el flujo. Solo autoriza hosts de archivos específicos en `extraHosts` si la institución los confirma. Las redirecciones a otros orígenes no reciben credenciales de Blackboard.

## Diagnóstico y recuperación

1. Verifica el proceso y la conexión por separado. `initialize` y `tools/list` miden el transporte desde el cliente que los realiza. Una prueba local no demuestra que el túnel externo funcione.
2. Llama a `bb_health_status`. Lee autenticación, vigencia, errores y hora de la última renovación verificada. Una respuesta HTTP 200 o un ping de mantenimiento no certifican renovación.
3. Usa `bb_course_access` para una materia autorizada. La identidad puede ser válida y una sección devolver 403. El servidor respeta pausas y evita reintentos de escrituras. Si aparece una restricción institucional no fuerces otra ruta.
4. Usa una nueva importación interactiva para la misma cuenta cuando se requiera. El servidor puede adoptar el nuevo archivo sin reiniciar. Una cuenta diferente requiere un estado y proceso separados.
5. Si una acción quedó en `sending` o `uncertain`, consulta `bb_action_history` con el identificador y `reconcile: true`. La confirmación automática solo procede de un comprobante del intento exacto previamente verificado. Para mensajes y foros se consulta actividad sin acreditar autoría de un envío. Revisa el destino manualmente y nunca repitas a ciegas.

## Cambiar de versión y revertir

Prepara una segunda copia en el SHA revisado, instala con el lockfile y repite la prueba del paquete. Guarda la entrada anterior del cliente antes de cambiar su comando. La configuración de `standard` no se debe copiar al perfil estudiantil. El catálogo de lectura ignora la bandera general de escrituras.

Para revertir, devuelve el cliente al ejecutable y carpeta de estado anteriores y actualiza su catálogo. La base pública de partida es `b077bc6`. No sobrescribas historiales de acciones con copias antiguas. Revisa cualquier resultado incierto antes de usar otro proceso escritor. `auth logout --purge` elimina la sesión y su clave, y no sustituye la gestión de las descargas o los historiales. No lo uses como método de actualización.

## Validación institucional pendiente

G6 requiere una prueba autorizada con la misma cuenta y un cliente externo. Registra solo horas, versión y códigos de estado. Verifica las lecturas antes de la expiración, observa la renovación después de una expiración admitida por el proveedor, comprueba que avance `lastVerifiedRenewalAt` y repite la lectura y el control de identidad desde el cliente. Comprueba por separado el reinicio del candidato. No fuerces caducidades, no captures secretos y no pruebes envíos. Una comprobación manual forzada aislada tampoco demuestra recuperación autónoma después de una expiración.
