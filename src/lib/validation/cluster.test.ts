import { describe, expect, it } from "vitest";

import {
  buildClusterFormSchema,
  clusterCredentialTestSchema,
  clusterConnectionTestSchema,
  createClusterSchema,
  defaultClusterFormValues,
  updateClusterSchema,
} from "./cluster";

describe("cluster validation", () => {
  it("coerces create payload port values", () => {
    const result = createClusterSchema.parse({
      name: "Prod Cluster",
      host: "clickhouse.example.com",
      port: "8123",
      protocol: "http",
      username: "monitor",
      password: "secret",
      useTLS: false,
      environment: "prod",
    });

    expect(result.port).toBe(8123);
  });

  it("allows blank passwords in edit mode form schema", () => {
    const result = buildClusterFormSchema(true).safeParse({
      name: "Prod Cluster",
      host: "clickhouse.example.com",
      port: 8123,
      protocol: "http",
      username: "monitor",
      password: "",
      useTLS: false,
      environment: "prod",
    });

    expect(result.success).toBe(true);
  });

  it("requires passwords in create mode form schema", () => {
    const result = buildClusterFormSchema(false).safeParse({
      name: "Prod Cluster",
      host: "clickhouse.example.com",
      port: 8123,
      protocol: "http",
      username: "monitor",
      password: "",
      useTLS: false,
      environment: "prod",
    });

    expect(result.success).toBe(false);
  });

  it("allows omitted passwords in update payloads", () => {
    const result = updateClusterSchema.safeParse({
      name: "Prod Cluster",
      host: "clickhouse.example.com",
      port: 8123,
      protocol: "http",
      username: "monitor",
      useTLS: true,
      environment: "prod",
    });

    expect(result.success).toBe(true);
  });

  it("accepts the exact ClickHouse topology name for health assessment", () => {
    const payload = {
      ...defaultClusterFormValues,
      name: "Prod Cluster",
      host: "clickhouse.example.com",
      username: "monitor",
      password: "secret",
      healthClusterName: "  Prod_Data.eu  ",
    };

    const form = buildClusterFormSchema(false).parse(payload);
    expect(createClusterSchema.parse(form).healthClusterName).toBe("Prod_Data.eu");
  });

  it("distinguishes clearing the health topology from omitting it in an update", () => {
    const payload = {
      name: "Prod Cluster",
      host: "clickhouse.example.com",
      port: 8123,
      protocol: "http",
      username: "monitor",
      environment: "prod",
    };

    expect(updateClusterSchema.parse(payload).healthClusterName).toBeUndefined();
    expect(updateClusterSchema.parse({ ...payload, healthClusterName: " " }).healthClusterName).toBeNull();
    expect(updateClusterSchema.parse({ ...payload, healthClusterName: null }).healthClusterName).toBeNull();
  });

  it("requires credentials for connection tests", () => {
    const result = clusterConnectionTestSchema.safeParse({
      host: "clickhouse.example.com",
      port: 8123,
      protocol: "http",
      username: "monitor",
      password: "",
      useTLS: true,
    });

    expect(result.success).toBe(false);
  });

  it("requires username and password for cluster credential tests", () => {
    const result = clusterCredentialTestSchema.safeParse({
      username: "monitor",
      password: "",
    });

    expect(result.success).toBe(false);
  });
});
