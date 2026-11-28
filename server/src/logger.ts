type Level = 'info' | 'warn' | 'error';

type Fields = Record<string, unknown>;

const silent =
  process.env.NODE_ENV === 'test' ||
  Boolean(process.env.VITEST);

export function serializeError(error: unknown): Fields {
  if (error instanceof Error) {
    return {
      name: error.name,
      message: error.message,
      stack: error.stack,
    };
  }
  return { value: String(error) };
}

function emit(level: Level, message: string, fields: Fields = {}): void {
  if (silent) return;
  const record = {
    time: new Date().toISOString(),
    level,
    service: 'pdfly',
    message,
    ...fields,
  };
  const line = JSON.stringify(record);
  if (level === 'error') console.error(line);
  else if (level === 'warn') console.warn(line);
  else console.log(line);
}

export const logger = {
  info(message: string, fields?: Fields): void {
    emit('info', message, fields);
  },
  warn(message: string, fields?: Fields): void {
    emit('warn', message, fields);
  },
  error(message: string, fields?: Fields): void {
    emit('error', message, fields);
  },
};
