/**
 * One-click demo workspaces.
 *
 * These are the PUBLIC development keys printed by `npm run db:seed`
 * (src/db/seed.ts). They are only offered in dev builds, or when the build
 * sets VITE_DEMO_MODE=true — never in a normal production build.
 */
export const DEMO_MODE =
  import.meta.env.DEV || import.meta.env.VITE_DEMO_MODE === "true";

export interface DemoWorkspace {
  label: string;
  key: string;
}

export const DEMO_WORKSPACES: DemoWorkspace[] = DEMO_MODE
  ? [
      {
        label: "Acme Telecom",
        key: "rk_dev_acme01_3f8c1d9a4b7e6c5d9f0a1b2c3d4e5f60718293a4b5c6d7e8f9012345678abcd",
      },
      {
        label: "Globex Voice",
        key: "rk_dev_globex02_9a8b7c6d5e4f30211203f4e5d6c7b8a9908172635445362718091a2b3c4d5e6f",
      },
    ]
  : [];

export function demoWorkspaceFor(key: string | null): DemoWorkspace | undefined {
  return key ? DEMO_WORKSPACES.find((w) => w.key === key) : undefined;
}
