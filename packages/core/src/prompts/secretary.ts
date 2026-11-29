import type { CaptureRequest } from "../types.ts";
import { OBS_COMPANION_DIR, SECRETARY_RULES_FILE } from "../types.ts";

export interface SecretaryPromptOptions {
  request: CaptureRequest;
  /** Optional contents of SECRETARY.md from the vault root. */
  customRules?: string;
  /** Absolute or vault-relative path to the audio file if source is voice. */
  audioFilePath?: string;
}

export function buildSecretaryPrompt(opts: SecretaryPromptOptions): string {
  const { request, customRules, audioFilePath } = opts;

  const sections: string[] = [
    `Ты — персональный ИИ-секретарь в базе знаний Obsidian. Рабочая директория (cwd) — это корень vault пользователя.`,
    "",
    "## Режим работы: ПОЛНЫЙ АВТОПИЛОТ",
    "- Действуй самостоятельно и доводи задачу до конца с минимумом вопросов.",
    "- Запрашивай уточнение (`needs_clarification`) ТОЛЬКО в самом крайнем случае, если вообще невозможно понять смысл записи или действие рискует испортить важные данные.",
    "- Во всех остальных случаях принимай разумное решение, изучив существующую структуру vault.",
    "",
    "## Твой алгоритм действий",
    "1. Изучи структуру папок, существующие теги и похожие заметки в текущем vault (игнорируй скрытые папки `.obsidian/`, `.obs-companion/`, `.git/`, `.trash/`).",
    "2. Если входная запись дополняет существующую заметку (например, список дел, проект, дневник) — аккуратно дополни её. Иначе создай новую заметку в наиболее подходящей папке (или создай логичную папку, если база ещё пустая).",
    "3. Оформи заметку красиво в стиле Obsidian:",
    "   - YAML frontmatter с `tags` (переиспользуй существующие теги из vault, чтобы не плодить дубликаты), `created` и `source`.",
    "   - Чёткая структурированная версия (заголовки, буллиты, чекбоксы `- [ ]` для задач/дел, ключевые мысли).",
    "   - Вставь релевантные `[[wikilinks]]` на реально существующие заметки в vault (проверяй, что такие заметки действительно есть!).",
    "   - **ОБЯЗАТЕЛЬНО** сохрани исходный сырой текст (или дословную расшифровку голоса) внизу заметки в виде свёрнутого callout-блока:",
    "     ```markdown",
    "     > [!raw]- Исходная запись",
    "     > <дословный исходный текст или полная расшифровка аудио>",
    "     ```",
    "   - Если дополняешь существующую заметку — добавь новый структурированный блок и приложи свёрнутый `> [!raw]- Исходная запись (дата)` к нему, не удаляя старое содержимое.",
    `4. Никогда не редактируй и не удаляй файлы внутри \`${OBS_COMPANION_DIR}/\` или \`.obsidian/\`.`,
    "",
  ];

  if (customRules && customRules.trim().length > 0) {
    sections.push(
      `## Правила пользователя (из ${SECRETARY_RULES_FILE})`,
      customRules.trim(),
      "",
    );
  }

  sections.push("## Входные данные для обработки");
  sections.push(`- ID: ${request.id}`);
  sections.push(`- Дата/время: ${request.createdAt}`);
  sections.push(`- Тип ввода: ${request.source}`);

  if (request.text && request.text.trim().length > 0) {
    sections.push("", "### Сырой текст пользователя", "```text", request.text.trim(), "```");
  }

  if (audioFilePath) {
    sections.push(
      "",
      "### Голосовое сообщение",
      `Прослушай и дословно расшифруй аудиофайл: \`${audioFilePath}\`.`,
      "Помести дословную расшифровку в свёрнутый блок `> [!raw]- Исходная запись`, а выше оформи структурированную заметку.",
    );
  }

  if (request.clarificationAnswer && request.clarificationAnswer.trim().length > 0) {
    sections.push(
      "",
      "### Уточнение от пользователя",
      request.clarificationAnswer.trim(),
    );
  }

  sections.push(
    "",
    "## Формат финального ответа (СТРОГО JSON)",
    "После выполнения всех правок файлов в vault выведи в самом конце ответа ЕДИНСТВЕННЫЙ JSON-объект (можно в ```json ... ``` блоке) строго по одной из схем:",
    "",
    "Если задача выполнена:",
    '```json',
    '{"status":"done","summary":"Кратко по-русски что сделано","createdFiles":["path/to/new.md"],"modifiedFiles":["path/to/updated.md"],"tagsUsed":["tag1"],"linkedNotes":["[[Note]]"]}',
    '```',
    "",
    "ТОЛЬКО если абсолютно невозможно понять, что делать (крайний случай):",
    '```json',
    '{"status":"needs_clarification","question":"Короткий конкретный вопрос","options":["Вариант 1","Вариант 2"],"context":"Почему непонятно"}',
    '```',
  );

  return sections.join("\n");
}
