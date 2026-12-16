import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Ban, KeyRound, Plus } from "lucide-react";
import { api, ApiError } from "@/lib/api";
import { useHandleUnauthorized } from "@/hooks/use-auth";
import { Button } from "@/components/ui/button";
import { Input, Label } from "@/components/ui/input";
import { Badge } from "@/components/ui/badge";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Skeleton } from "@/components/ui/skeleton";
import { EmptyState, ErrorState } from "@/components/states";

export function EndpointsPage() {
  const [url, setUrl] = useState("");
  const [secret, setSecret] = useState("");
  const [description, setDescription] = useState("");
  const [formError, setFormError] = useState<string | null>(null);
  const [rotatingId, setRotatingId] = useState<string | null>(null);
  const [newSecret, setNewSecret] = useState("");
  const queryClient = useQueryClient();

  const query = useQuery({
    queryKey: ["endpoints"],
    queryFn: api.endpoints,
    refetchInterval: 30_000,
  });
  useHandleUnauthorized(query.error);
  const endpoints = query.data?.endpoints ?? [];

  const invalidate = () => {
    void queryClient.invalidateQueries({ queryKey: ["endpoints"] });
  };

  const createMutation = useMutation({
    mutationFn: () =>
      api.createEndpoint({
        url,
        secret,
        description: description || undefined,
      }),
    onSuccess: () => {
      setUrl("");
      setSecret("");
      setDescription("");
      setFormError(null);
      invalidate();
    },
    onError: (e) =>
      setFormError(e instanceof ApiError ? e.message : "Create failed"),
  });

  const disableMutation = useMutation({
    mutationFn: (id: string) => api.disableEndpoint(id),
    onSuccess: invalidate,
    onError: (e) =>
      setFormError(e instanceof ApiError ? e.message : "Disable failed"),
  });

  const rotateMutation = useMutation({
    mutationFn: (id: string) => api.updateEndpoint(id, { secret: newSecret }),
    onSuccess: () => {
      setRotatingId(null);
      setNewSecret("");
      setFormError(null);
      invalidate();
    },
    onError: (e) =>
      setFormError(e instanceof ApiError ? e.message : "Rotation failed"),
  });

  return (
    <div className="space-y-6">
      <Card>
        <CardHeader>
          <CardTitle className="flex items-center gap-2">
            <Plus className="size-5" /> New customer webhook endpoint
          </CardTitle>
          <p className="text-sm text-muted-foreground">
            One active endpoint per workspace. The signing secret is write-only:
            it is encrypted by the backend and never shown again — you will only
            see its last 4 characters.
          </p>
        </CardHeader>
        <CardContent>
          <form
            className="grid gap-4 md:grid-cols-[2fr_2fr_1fr_auto] md:items-end"
            onSubmit={(e) => {
              e.preventDefault();
              if (!url || !secret) {
                setFormError("URL and signing secret are required");
                return;
              }
              createMutation.mutate();
            }}
          >
            <div className="space-y-2">
              <Label htmlFor="ep-url">Endpoint URL</Label>
              <Input
                id="ep-url"
                type="url"
                placeholder="https://your-app.example.com/webhooks/rana"
                value={url}
                onChange={(e) => setUrl(e.target.value)}
                required
              />
            </div>
            <div className="space-y-2">
              <Label htmlFor="ep-secret">Signing secret</Label>
              <Input
                id="ep-secret"
                type="password"
                autoComplete="new-password"
                placeholder="whsec_…"
                value={secret}
                onChange={(e) => setSecret(e.target.value)}
                required
              />
            </div>
            <div className="space-y-2">
              <Label htmlFor="ep-desc">Description (optional)</Label>
              <Input
                id="ep-desc"
                value={description}
                onChange={(e) => setDescription(e.target.value)}
              />
            </div>
            <Button type="submit" disabled={createMutation.isPending}>
              {createMutation.isPending ? "Creating…" : "Create endpoint"}
            </Button>
          </form>
          {formError ? (
            <p className="mt-3 text-sm text-destructive">{formError}</p>
          ) : null}
        </CardContent>
      </Card>

      <Card>
        <CardHeader>
          <CardTitle>Your endpoints</CardTitle>
        </CardHeader>
        <CardContent>
          {query.isPending ? (
            <Skeleton className="h-24 w-full" />
          ) : query.isError ? (
            <ErrorState
              message={(query.error as Error).message}
              onRetry={() => void query.refetch()}
            />
          ) : endpoints.length === 0 ? (
            <EmptyState
              title="No endpoints yet"
              description="Create one above to receive call.completed webhooks after processing."
            />
          ) : (
            <div className="space-y-3">
              {endpoints.map((ep) => (
                <div
                  key={ep.id}
                  className="flex flex-wrap items-center gap-3 rounded-lg border px-4 py-3"
                >
                  <Badge variant={ep.enabled ? "success" : "secondary"}>
                    {ep.enabled ? "Active" : "Disabled"}
                  </Badge>
                  <div className="min-w-0 flex-1">
                    <p className="truncate text-sm font-medium">{ep.url}</p>
                    <p className="text-xs text-muted-foreground">
                      {ep.description ?? "—"} · secret ••••{ep.secretLast4}
                    </p>
                  </div>
                  <div className="flex items-center gap-1">
                    <Button
                      variant="outline"
                      size="sm"
                      onClick={() => {
                        setRotatingId(rotatingId === ep.id ? null : ep.id);
                        setNewSecret("");
                      }}
                    >
                      <KeyRound className="mr-1 size-3" /> Rotate secret
                    </Button>
                    {ep.enabled ? (
                      <Button
                        variant="ghost"
                        size="sm"
                        disabled={disableMutation.isPending}
                        onClick={() => disableMutation.mutate(ep.id)}
                      >
                        <Ban className="mr-1 size-3" /> Disable
                      </Button>
                    ) : null}
                  </div>
                  {rotatingId === ep.id ? (
                    <form
                      className="flex w-full items-end gap-2 pt-2"
                      onSubmit={(e) => {
                        e.preventDefault();
                        if (newSecret) rotateMutation.mutate(ep.id);
                      }}
                    >
                      <div className="flex-1 space-y-1">
                        <Label htmlFor={`rotate-${ep.id}`}>
                          New signing secret
                        </Label>
                        <Input
                          id={`rotate-${ep.id}`}
                          type="password"
                          autoComplete="new-password"
                          value={newSecret}
                          onChange={(e) => setNewSecret(e.target.value)}
                          required
                        />
                      </div>
                      <Button
                        type="submit"
                        size="sm"
                        disabled={rotateMutation.isPending}
                      >
                        Save new secret
                      </Button>
                      <Button
                        type="button"
                        variant="ghost"
                        size="sm"
                        onClick={() => setRotatingId(null)}
                      >
                        Cancel
                      </Button>
                    </form>
                  ) : null}
                </div>
              ))}
            </div>
          )}
        </CardContent>
      </Card>
    </div>
  );
}
