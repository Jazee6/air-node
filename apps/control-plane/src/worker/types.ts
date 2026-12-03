export type SessionInfo = { id: string; adminId: string };

export type AppEnv = {
  Bindings: Env;
  Variables: { session: SessionInfo };
};
