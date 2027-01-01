import { z } from "zod";

export type IpcArgsSchema = z.ZodType<readonly unknown[]>;
export type IpcContractMap<TMethod extends string = string> = Record<
  TMethod,
  IpcArgsSchema
>;

export class IpcValidationError extends Error {
  readonly code = "IPC_VALIDATION_ERROR" as const;
  readonly channel: string;
  readonly method?: string;
  readonly issues: readonly z.core.$ZodIssue[];

  constructor(
    channel: string,
    message: string,
    issues: readonly z.core.$ZodIssue[] = [],
    method?: string,
  ) {
    super(message);
    this.name = "IpcValidationError";
    this.channel = channel;
    this.method = method;
    this.issues = issues;
  }
}

export function formatZodError(error: z.ZodError): string {
  return error.issues
    .slice(0, 4)
    .map((issue) => {
      const path = issue.path.length ? `${issue.path.join(".")}: ` : "";
      return `${path}${issue.message}`;
    })
    .join("; ");
}

export function parseIpcArgs<TSchema extends IpcArgsSchema>(
  schema: TSchema,
  args: unknown,
  channel: string,
  method?: string,
  fallbackMessage?: string,
): z.infer<TSchema> {
  if (!Array.isArray(args)) {
    throw new IpcValidationError(
      channel,
      fallbackMessage ?? `无效参数 (${channel}${method ? `.${method}` : ""})`,
      [],
      method,
    );
  }
  const parsed = schema.safeParse(args);
  if (!parsed.success) {
    const detail = formatZodError(parsed.error);
    const prefix = fallbackMessage ?? `无效参数 (${channel}${method ? `.${method}` : ""})`;
    throw new IpcValidationError(
      channel,
      detail ? `${prefix}: ${detail}` : prefix,
      parsed.error.issues,
      method,
    );
  }
  return parsed.data;
}

export function validateContractMethod<
  TContract extends IpcContractMap<string>,
  TMethod extends keyof TContract & string,
>(
  contract: TContract,
  channel: string,
  method: unknown,
  args: unknown,
  fallbackMessage?: string,
): { method: TMethod; args: z.infer<TContract[TMethod]> } {
  if (typeof method !== "string" || !Object.hasOwn(contract, method)) {
    throw new IpcValidationError(
      channel,
      fallbackMessage ?? `不支持的操作: ${String(method)}`,
      [],
      typeof method === "string" ? method : undefined,
    );
  }
  const schema = contract[method as TMethod];
  const parsed = parseIpcArgs(
    schema,
    args,
    channel,
    method,
    fallbackMessage,
  );
  return { method: method as TMethod, args: parsed };
}

export const noArgsSchema = z.tuple([]);
export const mediaTypeSchema = z.enum([
  "image",
  "music",
  "video",
  "novel",
  "comic",
]);
export const sortOrderSchema = z.enum(["name", "added", "recent"]);
export const nonEmptyStringSchema = z.string().min(1);
export const boundedIdSchema = z.string().min(1).max(1024);
export const hexMediaIdSchema = z.string().regex(/^[a-f0-9]{32}$/);
export const sessionIdSchema = z.string().regex(/^[\w-]{1,100}$/);
export const finiteNumberSchema = z.number().finite();
export const coordinateSchema = z
  .number()
  .finite()
  .refine((n) => Math.abs(n) < 1_000_000, "坐标超出范围");
export const surfaceCoordinateSchema = z
  .number()
  .finite()
  .refine((n) => Math.abs(n) < 50_000, "区域坐标超出范围");

export const progressSchema = z.looseObject({
  comicPageId: z.string().optional(),
  comicOffset: finiteNumberSchema.optional(),
  completed: z.boolean().optional(),
  position: finiteNumberSchema.optional(),
  duration: finiteNumberSchema.optional(),
  cfi: z.string().optional(),
  page: finiteNumberSchema.optional(),
  scroll: finiteNumberSchema.optional(),
  textOffset: finiteNumberSchema.optional(),
  href: z.string().optional(),
});

export const comicPreferencesSchema = z.looseObject({
  mode: z.enum(["single", "double", "scroll"]).optional(),
  rtl: z.boolean().optional(),
  fit: z.enum(["window", "width", "original"]).optional(),
  coverAlone: z.boolean().optional(),
  pairingOffset: z.boolean().optional(),
});

export const comicBookmarkSchema = z.looseObject({
  id: z.string().min(1),
  mediaId: z.string().min(1),
  pageId: z.string(),
  page: finiteNumberSchema,
  offset: finiteNumberSchema,
  createdAt: finiteNumberSchema,
});

export const mediaQuerySchema = z.looseObject({
  libraryId: z.string().optional(),
  type: mediaTypeSchema.optional(),
  search: z.string().optional(),
  favorite: z.boolean().optional(),
  recent: z.boolean().optional(),
  folder: z.string().optional(),
  sort: sortOrderSchema.optional(),
  offset: finiteNumberSchema.optional(),
  limit: finiteNumberSchema.optional(),
  anchorId: z.string().optional(),
  browse: z.boolean().optional(),
});

export const downloadActionSchema = z.enum([
  "pause",
  "resume",
  "cancel",
  "delete",
]);
