import winston from 'winston';

const LOG_FORMAT = winston.format.combine(
  winston.format.timestamp({ format: 'YYYY-MM-DD HH:mm:ss' }),
  winston.format.errors({ stack: true }),
  winston.format.printf(({ timestamp, level, message, component, ...meta }) => {
    const comp = component ? `[${component}]` : '';
    const metaStr = Object.keys(meta).length ? ` ${JSON.stringify(meta)}` : '';
    return `${timestamp} ${level.toUpperCase().padEnd(5)} ${comp} ${message}${metaStr}`;
  })
);

export const logger = winston.createLogger({
  level: process.env.LOG_LEVEL || 'info',
  format: LOG_FORMAT,
  transports: [
    new winston.transports.Console(),
    new winston.transports.File({ filename: 'soya.log', maxsize: 10_000_000, maxFiles: 3 }),
  ],
});

export function createLogger(component: string) {
  return logger.child({ component });
}
