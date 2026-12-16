import { useQuery } from "@tanstack/react-query";
import { Plug } from "lucide-react";
import { PageHeader } from "@/components/kit";
import { api } from "@/lib/api";
import { useHandleUnauthorized } from "@/hooks/use-auth";
import { Badge } from "@/components/ui/badge";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { EmptyState, ErrorState, TableSkeleton } from "@/components/states";
import { formatDateTime } from "@/lib/utils";
import { EndpointsPage } from "@/pages/Endpoints";

export function ProvidersPage() {
  const query = useQuery({
    queryKey: ["provider-accounts"],
    queryFn: api.providerAccounts,
    refetchInterval: 10_000,
  });
  useHandleUnauthorized(query.error);
  const origin =
    (import.meta.env.VITE_API_BASE_URL as string | undefined) ??
    "http://localhost:3000";

  return (
    <div className="space-y-8">
      <PageHeader
        title="Providers & Webhooks"
        description="Where call events come in (provider accounts) and where processed results go out (customer webhook endpoints)."
      />
      <section className="space-y-3">
        <div>
          <h2 className="text-base font-semibold">Provider accounts (inbound)</h2>
          <p className="text-sm text-muted-foreground">
            Phone providers send signed webhooks to the URL shown for each
            account. The signing secret is encrypted at rest and never shown.
          </p>
        </div>
        {query.isPending ? (
          <TableSkeleton rows={2} />
        ) : query.isError ? (
          <ErrorState
            message={(query.error as Error).message}
            onRetry={() => void query.refetch()}
          />
        ) : query.data.provider_accounts.length === 0 ? (
          <EmptyState
            title="No provider accounts"
            description="Run npm run db:seed to create demo provider accounts."
          />
        ) : (
          <div className="grid gap-4 lg:grid-cols-2">
            {query.data.provider_accounts.map((a) => (
              <Card key={a.id}>
                <CardHeader className="flex flex-row items-center justify-between space-y-0">
                  <CardTitle className="flex items-center gap-2 text-base capitalize">
                    <Plug className="size-4 text-muted-foreground" />
                    {a.provider} · {a.external_account_id}
                  </CardTitle>
                  <Badge variant={a.enabled ? "success" : "secondary"}>
                    {a.enabled ? "Enabled" : "Disabled"}
                  </Badge>
                </CardHeader>
                <CardContent className="space-y-3 text-sm">
                  <div>
                    <p className="text-xs text-muted-foreground">
                      Webhook URL (POST)
                    </p>
                    <code className="block break-all rounded bg-slate-100 px-2 py-1 text-xs">
                      {origin.replace(/\/$/, "")}
                      {a.ingest_path}
                    </code>
                  </div>
                  <dl className="grid grid-cols-2 gap-3">
                    <div>
                      <dt className="text-xs text-muted-foreground">
                        Signing secret
                      </dt>
                      <dd className="font-mono text-xs">
                        ••••••••{a.signing_secret_last4}
                      </dd>
                    </div>
                    <div>
                      <dt className="text-xs text-muted-foreground">
                        Secret rotation
                      </dt>
                      <dd>
                        {a.rotation_in_progress ? (
                          <Badge variant="warning">In grace window</Badge>
                        ) : (
                          <span className="text-xs">None in progress</span>
                        )}
                      </dd>
                    </div>
                    <div>
                      <dt className="text-xs text-muted-foreground">
                        Events received
                      </dt>
                      <dd className="font-medium">{a.event_count}</dd>
                    </div>
                    <div>
                      <dt className="text-xs text-muted-foreground">
                        Last event
                      </dt>
                      <dd className="text-xs">{formatDateTime(a.last_event_at)}</dd>
                    </div>
                  </dl>
                </CardContent>
              </Card>
            ))}
          </div>
        )}
      </section>

      <section className="space-y-3">
        <div>
          <h2 className="text-base font-semibold">
            Customer webhook endpoints (outbound)
          </h2>
          <p className="text-sm text-muted-foreground">
            After a call is processed, a signed webhook is delivered here.
          </p>
        </div>
        <EndpointsPage />
      </section>
    </div>
  );
}
