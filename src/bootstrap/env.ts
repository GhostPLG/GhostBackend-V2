import "dotenv/config";

const required = (key: string, minLength?: number): string => {
  const value = process.env[key];
  if (!value) throw new Error(`Variável de ambiente ausente: ${key}`);
  
  if (minLength && value.length < minLength) {
    throw new Error(
      `Variável ${key} deve ter pelo menos ${minLength} caracteres. ` +
      `Atualmente tem ${value.length} caracteres.`
    );
  }
  
  return value;
};

const validateSecret = (key: string, value: string): string => {
  const isProduction = process.env.NODE_ENV === "production";
  const minLength = isProduction ? 32 : 1;
  
  if (value.length < minLength) {
    const envType = isProduction ? "PRODUÇÃO" : "desenvolvimento";
    throw new Error(
      `[${envType}] ${key} muito curto! Deve ter pelo menos ${minLength} caracteres. ` +
      `Use: openssl rand -base64 32`
    );
  }
  
  const defaultValues = [
    "troque-este-segredo-em-producao",
    "troque-este-outro-segredo-em-producao",
    "secret",
    "123456",
    "password",
    "test",
    "dev",
  ];
  
  if (!isProduction && defaultValues.includes(value.toLowerCase())) {
    console.warn(
      `[WARN] ${key} está usando um valor padrão inseguro! ` +
      `Em produção, isso causará ERRO. Gerar valor seguro: openssl rand -base64 32`
    );
  }
  
  return value;
};

export const env = {
  port: Number(process.env.PORT ?? 3551),
  mongoUri: required("MONGODB_URI"),
  jwtSecret: validateSecret("JWT_SECRET", required("JWT_SECRET")),
  ticketSecret: process.env.TICKET_SECRET 
    ? validateSecret("TICKET_SECRET", process.env.TICKET_SECRET)
    : validateSecret("JWT_SECRET", required("JWT_SECRET")),
  publicHost: process.env.PUBLIC_HOST ?? "127.0.0.1",
  publicPort: Number(process.env.PUBLIC_PORT ?? 3551),
  gameServerIp: process.env.GAME_SERVER_IP ?? "127.0.0.1",
  gameServerPort: Number(process.env.GAME_SERVER_PORT ?? 7777),
  nodeEnv: process.env.NODE_ENV ?? "development",
} as const;

console.log(`[config] ambiente: ${env.nodeEnv}`);
console.log(`[config] porta: ${env.port}`);
console.log(`[config] host público: ${env.publicHost}:${env.publicPort}`);
