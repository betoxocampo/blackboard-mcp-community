# ChatGPT con Secure MCP Tunnel

Cada estudiante mantiene **su propia instalación y su propio túnel privado**. El proceso sirve una sola cuenta. Cualquier persona con acceso efectivo al conector podría consultar esa cuenta. No compartas el conector con la clase. Si no puedes limitar el acceso a ti mismo, usa un cliente local de confianza.

## Requisitos

- Usa [ChatGPT en la web con permiso para agregar un servidor MCP](https://developers.openai.com/api/docs/guides/custom-mcp-server). La disponibilidad depende de la cuenta y las políticas del espacio de trabajo.
- Necesitas acceso a la [configuración de túneles](https://platform.openai.com/settings/organization/tunnels), un túnel asociado con tu espacio de ChatGPT y permiso para utilizarlo. El administrador debe autorizar la creación o administración cuando corresponda. Comprueba las [instrucciones oficiales de Secure MCP Tunnel](https://developers.openai.com/api/docs/guides/secure-mcp-tunnels).
- Instala el [cliente completo oficial](https://github.com/openai/tunnel-client/releases/latest) en el equipo que ejecutará el MCP. Comprueba la suma publicada para tu plataforma. El binario reducido de ejecución puede carecer de los comandos de configuración. La receta de esta guía es para Bash en Debian o Linux. Usa rutas absolutas sencillas sin espacios para el túnel.
- Ten lista una clave de ejecución del túnel en el gestor de secretos del equipo. La cuenta de Blackboard y la clave del túnel tienen funciones diferentes. Nunca añadas claves al comando del servidor, a un repositorio o a un chat.

## Preparar el equipo

Descomprime el ZIP de la versión en una carpeta privada permanente y abre una terminal allí. Instala Node.js 26 con npm. Sustituye el dominio por el origen HTTPS real de tu universidad.

```sh
node setup.mjs
node dist/cli.js auth login --account campus --url https://tu-universidad.example.edu
node dist/cli.js auth status --account campus
node dist/cli.js install chatgpt --account campus
```

El último comando imprime tres instrucciones locales. Revisa las rutas y guarda la salida en privado. El MCP no abre un puerto público ni transmite el inicio de sesión a tus compañeros. Los datos que consultes con el asistente sí llegan al servicio de IA que elijas.

## Crear el perfil de túnel

1. Abre la configuración de túneles de OpenAI Platform. Selecciona tu espacio de ChatGPT y crea un túnel privado. No reutilices el de otro estudiante.
2. En la misma terminal proporciona el identificador en `TUNNEL_ID` y la clave en `CONTROL_PLANE_API_KEY`. Si las introduces manualmente en Bash puedes usar las líneas siguientes. Ciérrala al terminar y evita grabaciones de pantalla o depuración de comandos.

```bash
set +x
read -r -p 'Tunnel ID > ' TUNNEL_ID
read -rs -p 'Runtime key > ' CONTROL_PLANE_API_KEY
printf '\n'
export CONTROL_PLANE_API_KEY
```

3. Ejecuta una sola vez la línea generada de `tunnel-client init`. No fuerces la sustitución de un perfil previo. Para una actualización sigue [la guía de operación](operacion.md).
4. Ejecuta la línea de `doctor` y revisa los avisos. Arranca la línea de `run` y mantenla en ejecución. Usa una sola instancia por túnel stdio. Al terminar, detén el proceso con Ctrl+C y ejecuta `unset CONTROL_PLANE_API_KEY TUNNEL_ID`.
5. En ChatGPT abre el área de plugins o aplicaciones, agrega un servidor MCP personalizado y selecciona **Tunnel**. Elige el túnel propio, revisa las herramientas y los permisos, instala el conector y abre una conversación nueva. La sesión de Blackboard se mantiene local. El servidor no incorpora autorización multiusuario. Evita la publicación en espacios compartidos.
6. Pregunta «¿Qué versión de Blackboard MCP tengo y qué información comprobaste?». La herramienta `bb_health_status` consulta el origen real. Para verificar solo la instalación local sin acceder a Blackboard usa `node dist/cli.js check`.

## Diagnóstico

| Síntoma | Comprobación |
|---|---|
| No aparece Tunnel | Confirma la asociación y los permisos de ChatGPT y Platform por separado. Si no tienes acceso, usa `install generic` en un cliente stdio |
| No existe init | Descarga el cliente completo para tu sistema |
| El conector muestra una versión anterior | Comprueba la ruta y el proceso. Si ya actualizaste el catálogo del conector y confirmaste los cambios, abre una conversación nueva |
| El estado indica que falta la cuenta | Ejecuta el login con el mismo usuario del sistema, raíz de estado y nombre de cuenta del perfil |
| Se supera el límite del cliente | Genera otra entrada con `--pack core` o un solo grupo y actualiza el catálogo |
| La sesión vence | Completa el acceso institucional normal y vuelve a importar la sesión cuando el proveedor lo requiera |

## English

Use your own private tunnel and local user. A single server represents one student. Do not grant other people access. Follow the [official tunnel instructions](https://developers.openai.com/api/docs/guides/secure-mcp-tunnels) and [ChatGPT plugin setup](https://developers.openai.com/plugins/deploy/connect-chatgpt). Use the full client for setup. Run the four local commands above with your HTTPS origin, set the tunnel ID and runtime key privately, and use the generated profile commands. Keep one stdio client running. Select your tunnel in ChatGPT and install the plugin for yourself. If access cannot be restricted to you, use a trusted local stdio client.
