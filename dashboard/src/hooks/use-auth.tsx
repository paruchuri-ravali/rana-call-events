import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useState,
  type ReactNode,
} from "react";
import { clearStoredApiKey, getStoredApiKey, storeApiKey } from "@/lib/api";

interface AuthState {
  apiKey: string | null;
  connect: (key: string) => void;
  disconnect: () => void;
}

const AuthContext = createContext<AuthState | null>(null);

export function AuthProvider({ children }: { children: ReactNode }) {
  const [apiKey, setApiKey] = useState<string | null>(() => getStoredApiKey());

  const connect = useCallback((key: string) => {
    const trimmed = key.trim();
    if (!trimmed) return;
    storeApiKey(trimmed);
    setApiKey(trimmed);
  }, []);

  const disconnect = useCallback(() => {
    clearStoredApiKey();
    setApiKey(null);
  }, []);

  const value = useMemo(
    () => ({ apiKey, connect, disconnect }),
    [apiKey, connect, disconnect],
  );

  return <AuthContext.Provider value={value}>{children}</AuthContext.Provider>;
}

export function useAuth(): AuthState {
  const ctx = useContext(AuthContext);
  if (!ctx) throw new Error("useAuth must be used within AuthProvider");
  return ctx;
}

/** Disconnect (back to the lock screen) whenever a query fails with 401. */
export function useHandleUnauthorized(error: unknown): void {
  const { disconnect } = useAuth();
  useEffect(() => {
    if (
      error !== null &&
      typeof error === "object" &&
      "status" in error &&
      (error as { status?: unknown }).status === 401
    ) {
      disconnect();
    }
  }, [error, disconnect]);
}
