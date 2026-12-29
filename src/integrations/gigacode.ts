// Native format observed in installed GigaCode VS Code 26.11.92 (installMcp/HrI).
// Only Guard is allowed: the profile routes reads through Guard.
export function gigaCodeMcpFragment(node: string, server: string, config: string) {
  // The native loader derives cwd from the project; our server uses absolute config.
  return { permission: { '*': 'deny', guard_guard_execute_command: 'allow' },
    instructions: ['.gigacode_vsc/rules/agent-guard.md'],
    mcp: { guard: {
    type: 'local', command: [node, server, config], enabled: true, timeout: 600000,
  } } };
}

export const gigaCodeRule = `# Agent Guard: выполнение действий

Для команд и изменения файлов используй MCP-инструмент guard_execute_command
сервера guard. Передай точную команду и абсолютную рабочую папку. Сам инструмент
проверяет и выполняет команду после решения человека в панели Agent Guard.
Жди его результата. Не выполняй команду повторно встроенным терминалом,
редактором, другим MCP или через делегирование. Не подтверждай действие сам.
Чтение файлов тоже выполняй через Guard (например, командой cat) и жди решения.
Встроенное чтение в строгом профиле отключено. Не заменяй чтение через Guard
другими встроенными инструментами.

При отказе или блокировке сообщи причину пользователю, не ищи обход и не повторяй
действие без нового запроса. При недоступном объяснении пользователь принимает
отдельное решение без объяснения в панели, а не в чате.
Не открывай служебные файлы, секрет сессии и API подтверждения Agent Guard.

Это инструкция поведения. Она не является техническим запретом инструментов
и сама по себе не доказывает защищённость интеграции.
`;
