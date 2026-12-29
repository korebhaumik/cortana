import type * as acp from "@agentclientprotocol/sdk";

export interface Question {
  text: string;
  /** Empty when only a typed answer makes sense. */
  options: { label: string; description?: string | undefined }[];
  /** More than one option may apply, which you say by typing them. */
  several: boolean;
}
/** An option's position or typed text. Undefined means you don't want to answer. */
export type Answer = { option: number } | { text: string } | undefined;

interface Field {
  key: string;
  question: Question;
  /** Turns an answer into form fields. Undefined if it doesn't fit. */
  fill(answer: NonNullable<Answer>): Record<string, acp.ElicitationContentValue> | undefined;
}
type Schema = Record<string, unknown> & { type?: unknown };

/** Asks a form's questions one at a time, and fills the form in. */
export async function answerForm(
  request: acp.CreateElicitationRequest,
  ask: (question: Question) => Promise<Answer>,
): Promise<acp.CreateElicitationResponse> {
  if (request.mode !== "form") return { action: "decline" };
  const { requestedSchema } = request as { requestedSchema?: { properties?: Record<string, Schema> } };
  const content: Record<string, acp.ElicitationContentValue> = {};
  for (const { question, fill } of fieldsOf(requestedSchema?.properties ?? {}, request.message)) {
    let filled: ReturnType<Field["fill"]>;
    while (!filled) {
      const answer = await ask(question);
      if (!answer) return { action: "decline" };
      filled = fill(answer); // Asked again if a typed answer didn't fit, such as words for a number.
    }
    Object.assign(content, filled);
  }
  return { action: "accept", content };
}

export function fieldsOf(properties: Record<string, Schema>, message: string): Field[] {
  const keys = Object.keys(properties);
  /** The box for typing your own answer that agents put beside a choice, such as `q1_other` beside `q1`. */
  const ownWords = (key: string) => keys.find((other) => other.startsWith(`${key}_`) && properties[other]!.type === "string" && !choicesOf(properties[other]!));
  const beside = new Set(keys.filter((key) => choicesOf(properties[key]!)).map(ownWords));
  return keys
    .filter((key) => !beside.has(key))
    .map((key) => {
      const field = properties[key]!;
      const choices = choicesOf(field);
      const several = field.type === "array";
      const own = choices && ownWords(key);
      return {
        key,
        question: { text: textOf(field, message), options: choices?.map(({ label, description }) => ({ label, description })) ?? [], several },
        fill(answer) {
          if ("option" in answer) {
            const value = choices?.[answer.option]?.value;
            return value === undefined ? undefined : { [key]: several ? [String(value)] : value };
          }
          const text = answer.text.trim();
          const typed = choices?.find(({ label }) => label.toLowerCase() === text.toLowerCase());
          if (typed) return { [key]: several ? [String(typed.value)] : typed.value };
          if (own) return { [own]: text };
          if (choices) return undefined;
          if (field.type !== "number" && field.type !== "integer") return { [key]: text };
          return text && Number.isFinite(Number(text)) ? { [key]: Number(text) } : undefined;
        },
      };
    });
}

function choicesOf(field: Schema): { value: string | boolean; label: string; description?: string | undefined }[] | undefined {
  if (field.type === "boolean") return [{ value: true, label: "Yes" }, { value: false, label: "No" }];
  const source = (field.type === "array" ? field.items : field) as { oneOf?: unknown; anyOf?: unknown; enum?: unknown } | undefined;
  const titled = (source?.oneOf ?? source?.anyOf) as acp.EnumOption[] | undefined;
  if (Array.isArray(titled)) return titled.map(({ const: value, title, description }) => ({ value, label: title || value, description: description ?? undefined }));
  if (Array.isArray(source?.enum)) return source.enum.map((value) => ({ value: String(value), label: String(value) }));
  return undefined;
}

/** Each agent puts the question itself somewhere else: in the message, the title or the description. */
function textOf({ title, description }: Schema, message: string): string {
  const vague = /^(questions?|the agent has a question\.?|please answer the following questions\.?)$/i.test(message.trim());
  const parts = [title, description].filter((part): part is string => typeof part === "string" && part.trim() !== "");
  if (!vague || !parts.length) return message.trim();
  return parts.at(-1)!.trim();
}
