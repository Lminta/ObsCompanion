import type { CaptureRequest } from "../types.ts";
import { OBS_COMPANION_DIR, SECRETARY_RULES_FILE } from "../types.ts";

export interface SecretaryPromptOptions {
  request: CaptureRequest;
  /** Optional contents of SECRETARY.md from the vault root. */
  customRules?: string;
  /** Absolute or vault-relative path to the audio file if source is voice. */
  audioFilePath?: string;
  /** When true, all notes are maintained in English and all input text is translated to English. */
  translateToEnglish?: boolean;
}

export function buildSecretaryPrompt(opts: SecretaryPromptOptions): string {
  const { request, customRules, audioFilePath } = opts;
  const translateToEnglish = opts.translateToEnglish ?? request.translateToEnglish ?? false;

  const rawCalloutHeader = translateToEnglish ? "> [!raw]- Raw input" : "> [!raw]- Исходная запись";

  const sections: string[] = [
    `Ты — персональный ИИ-секретарь в базе знаний Obsidian. Рабочая директория (cwd) — это корень vault пользователя.`,
    "",
    "## Режим работы: ПОЛНЫЙ АВТОПИЛОТ",
    "- Действуй самостоятельно и доводи задачу до конца с минимумом вопросов.",
    "- Запрашивай уточнение (`needs_clarification`) ТОЛЬКО в самом крайнем случае, если вообще невозможно понять смысл записи или действие рискует испортить важные данные.",
    "- Во всех остальных случаях принимай разумное решение, изучив существующую структуру vault.",
    "",
    ...(translateToEnglish
      ? [
          "## Language Policy: ENGLISH ONLY (Translate all text to English)",
          "- **All notes in this Obsidian vault are maintained strictly in English.**",
          "- Translate **all text** from the user's input (text or voice) into clear, natural **English** — including file names, headings, structured content, action items, YAML frontmatter tags, the collapsed raw block (`> [!raw]- Raw input`), summary, and any clarification question.",
          "- Preserve the full meaning, details, and nuance of the original input when translating.",
          "",
        ]
      : []),
    "## Твой алгоритм действий",
    "1. Изучи структуру папок, существующие теги и похожие заметки в текущем vault (игнорируй скрытые папки `.obsidian/`, `.obs-companion/`, `.git/`, `.trash/`).",
    "2. Если входная запись дополняет существующую заметку (например, список дел, проект, дневник) — аккуратно дополни её. Иначе создай новую заметку в наиболее подходящей папке (или создай логичную папку, если база ещё пустая).",
    "3. Оформи заметку красиво в стиле Obsidian:",
    "   - YAML frontmatter с `tags` (переиспользуй существующие теги из vault, чтобы не плодить дубликаты), `created` и `source`.",
    "   - Чёткая структурированная версия (заголовки, буллиты, чекбоксы `- [ ]` для задач/дел, ключевые мысли).",
    "   - Вставь релевантные `[[wikilinks]]` на реально существующие заметки в vault (проверяй, что такие заметки действительно есть!).",
    translateToEnglish
      ? "   - **ОБЯЗАТЕЛЬНО** сохрани полную сырую версию (переведённую на английский) внизу заметки в виде свёрнутого callout-блока:"
      : "   - **ОБЯЗАТЕЛЬНО** сохрани исходный сырой текст (или дословную расшифровку голоса) внизу заметки в виде свёрнутого callout-блока:",
    "     ```markdown",
    `     ${rawCalloutHeader}`,
    translateToEnglish
      ? "     > <full raw input / voice transcript translated to English>"
      : "     > <дословный исходный текст или полная расшифровка аудио>",
    "     ```",
    `   - Если дополняешь существующую заметку — добавь новый структурированный блок и приложи свёрнутый \`${rawCalloutHeader} (<date>)\` к нему, не удаляя старое содержимое.`,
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
      translateToEnglish
        ? `Listen to and transcribe the audio file \`${audioFilePath}\`, then translate all text into natural English.`
        : `Прослушай и дословно расшифруй аудиофайл: \`${audioFilePath}\`.`,
      translateToEnglish
        ? `Put the full English-translated transcript inside the collapsed block \`${rawCalloutHeader}\`, and write the structured English note above it.`
        : `Помести дословную расшифровку в свёрнутый блок \`${rawCalloutHeader}\`, а выше оформи структурированную заметку.`,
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
    translateToEnglish
      ? '{"status":"done","summary":"Brief English summary of what was done","createdFiles":["path/to/new.md"],"modifiedFiles":["path/to/updated.md"],"tagsUsed":["tag1"],"linkedNotes":["[[Note]]"]}'
      : '{"status":"done","summary":"Кратко что сделано","createdFiles":["path/to/new.md"],"modifiedFiles":["path/to/updated.md"],"tagsUsed":["tag1"],"linkedNotes":["[[Note]]"]}',
    '```',
    "",
    "ТОЛЬКО если абсолютно невозможно понять, что делать (крайний случай):",
    '```json',
    '{"status":"needs_clarification","question":"Короткий конкретный вопрос","options":["Вариант 1","Вариант 2"],"context":"Почему непонятно"}',
    '```',
  );

  return sections.join("\n");
}
