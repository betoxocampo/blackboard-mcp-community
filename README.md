# Blackboard MCP Community

Conecta Blackboard Learn Ultra a ChatGPT o a otro asistente con MCP. Ya puedes preguntarle cosas como estas.

- ¿Dónde dejó el profe el PDF de la clase pasada?
- ¿Qué tengo que entregar esta semana?
- ¿Mi tarea quedó enviada o sigue en borrador?

Si el asistente no pudo revisar una materia, te lo dice.

## Cómo empezar

Instala [Node.js 26 con npm](https://nodejs.org/) y [descarga el ZIP para estudiantes](https://github.com/betoxocampo/blackboard-mcp-community/releases/latest). Lo encuentras en **Assets** como `blackboard-mcp-community-<versión>.zip`.

Descomprime el ZIP, abre una terminal en esa carpeta y ejecuta el instalador. La primera vez necesitas internet.

```sh
node setup.mjs
```

Inicia sesión en Blackboard desde tu navegador. En el primer comando cambia la dirección por la de tu universidad, sin `/ultra` ni lo que venga después.

```sh
node dist/cli.js auth login --account campus --url https://tu-universidad.example.edu
node dist/cli.js auth status --account campus
```

`campus` es el nombre local de tu cuenta. Puedes dejarlo así.

## Conecta tu asistente

**Para ChatGPT**, sigue la [guía del túnel privado](guide/chatgpt.md). Tu cuenta necesita acceso a esa función.

**Para otros asistentes** con MCP por stdio, copia la configuración que genera este comando.

```sh
node dist/cli.js install generic --account campus
```

Si usas Codex, Cursor, Claude Desktop o VS Code, cambia `generic` por `codex`, `cursor`, `claude-desktop` o `vscode`.

Empiezas en modo de solo lectura. **Comparte el enlace del proyecto y guarda para ti tu sesión y tu túnel.** Cada quien necesita su propia instalación. Revisa qué datos permite compartir tu universidad con la IA.

## Si algo falla

Ejecuta `node dist/cli.js check` para comprobar la instalación sin entrar en Blackboard. Si actualizaste el conector en ChatGPT y sigues viendo las herramientas anteriores, abre una conversación nueva.

[Más preguntas](guide/matrix.md) · [Herramientas](guide/catalog.md) · [Configuración y actualizaciones](guide/operacion.md) · [Pruebas](guide/validation.md) · [English](guide/english.md)

Este proyecto parte de [blackboard-mcp](https://github.com/felipedias-ie/blackboard-mcp), de [@felipedias-ie](https://github.com/felipedias-ie) y [sus colaboradores](https://github.com/felipedias-ie/blackboard-mcp/graphs/contributors). [Licencia MIT](LICENSE).
