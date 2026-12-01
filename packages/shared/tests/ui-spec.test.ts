import { describe, expect, it } from "vitest";
import {
  pluginUiSpecIssues,
  pluginUiSpecSchema,
} from "../src/schemas/ui-spec.js";

const paths = (spec: unknown) =>
  pluginUiSpecIssues(spec, "owner").map((issue) => issue.path);

describe("plugin UI spec rules", () => {
  it("accepts registered components, named slots, and nested repeats", () => {
    expect(
      pluginUiSpecIssues(
        {
          id: "nested-list",
          view: {
            component: "Stack",
            repeat: { statePath: "/groups", key: "id" },
            slots: {
              content: [
                {
                  component: "Card",
                  repeat: { statePath: { $item: "items" }, key: "id" },
                  children: [
                    {
                      component: "Button",
                      on: {
                        click: {
                          action: "invokeCommand",
                          params: { args: { sides: { $item: "sides" } } },
                        },
                      },
                    },
                  ],
                },
              ],
            },
          },
        },
        "owner",
      ),
    ).toEqual([]);
  });

  it("rejects unknown components with a nested path", () => {
    expect(
      paths({
        view: {
          component: "Stack",
          slots: { footer: [{ component: "ArbitraryPluginWidget" }] },
        },
      }),
    ).toContain("view.slots.footer[0].component");
  });

  it("rejects malformed graph-bearing fields", () => {
    expect(
      paths({
        view: {
          component: "Stack",
          children: "not-an-array",
          repeat: { statePath: { $state: "/items" } },
        },
      }),
    ).toEqual(
      expect.arrayContaining(["view.children", "view.repeat.statePath"]),
    );
  });

  it("requires exactly one of view and webview", () => {
    expect(paths({ id: "empty" })).toEqual(["view"]);
    expect(
      paths({ view: { component: "Text" }, webview: { entry: "./a.html" } }),
    ).toEqual(["webview"]);
  });

  it("permits own bindings and explicit own namespaces", () => {
    expect(
      pluginUiSpecIssues(
        {
          dataSource: {
            namespace: "records",
            bindings: { nodes: "characters", edges: "relationships-v2" },
          },
          view: {
            component: "Text",
            props: { action: { pluginId: "owner", runtimeId: "owner/run" } },
          },
        },
        "owner",
      ),
    ).toEqual([]);
  });

  it.each(["pluginId", "sourcePlugin", "sourcePluginId"])(
    "rejects foreign and dynamic %s bindings anywhere in the spec",
    (key) => {
      for (const value of ["other", { $state: "/target" }])
        expect(
          paths({
            view: {
              component: "Stack",
              children: [{ component: "Text", props: { [key]: value } }],
            },
          }),
        ).toEqual([`view.children[0].props.${key}`]);
    },
  );

  it.each([
    { nodes: { $state: "/target" } },
    { nodes: "other/records" },
    { "../other": "records" },
    { nodes: "" },
  ])("rejects dynamic or qualified namespace bindings: %j", (bindings) => {
    expect(
      paths({ dataSource: { bindings }, view: { component: "Text" } })[0],
    ).toMatch(/^dataSource\.bindings/);
  });

  it("rejects an item field written as a state path", () => {
    expect(
      pluginUiSpecIssues(
        { view: { component: "Text", props: { content: { $item: "/name" } } } },
        "owner",
      ),
    ).toEqual([
      expect.objectContaining({
        path: "view.props.content.$item",
        message: expect.stringContaining(
          'write the item\'s field name ("name")',
        ),
      }),
    ]);
  });

  it("validates explicit navigation destinations independently of icons", () => {
    const view = { component: "Text" };
    expect(
      paths({ id: "gallery", navTarget: "images", icon: "book-open", view }),
    ).toEqual([]);
    expect(paths({ navTarget: "unknown", view })).toEqual(["navTarget"]);
  });

  it.each(["session.characters", "session.characterSchema"] as const)(
    "forbids non-session-bridge webviews from declaring dataSource.source %s",
    (source) => {
      const spec = {
        id: "roster",
        label: "Roster",
        dataSource: { source },
        webview: { entry: "./roster.html" },
      };
      expect(pluginUiSpecSchema.safeParse(spec).success).toBe(false);
      for (const slot of [undefined, "right", "message", "view"] as const) {
        const issues = pluginUiSpecIssues(spec, "owner", slot);
        expect(issues).toContainEqual({
          path: "dataSource.source",
          message: expect.stringMatching(/bridge.*session/i),
        });
        expect(
          issues.find((issue) => issue.path === "dataSource.source")?.message,
        ).toMatch(/consent|capability/i);
      }
    },
  );

  it.each(["session.characters", "session.characterSchema"] as const)(
    "allows json-render views and session-bridge webviews when %s is declared",
    (source) => {
      expect(
        pluginUiSpecIssues(
          {
            id: "roster",
            label: "Roster",
            dataSource: { source },
            view: { component: "Text" },
          },
          "owner",
          "right",
        ),
      ).toEqual([]);
      expect(
        pluginUiSpecIssues(
          {
            id: "roster",
            label: "Roster",
            bridge: "session",
            dataSource: { source },
            webview: { entry: "./roster.html" },
          },
          "owner",
          "view",
        ),
      ).toEqual([]);
      expect(
        pluginUiSpecIssues(
          {
            id: "map",
            label: "Map",
            dataSource: { namespace: "map" },
            webview: { entry: "./map.html" },
          },
          "owner",
          "right",
        ),
      ).toEqual([]);
    },
  );
});

describe("row template and value-label contracts", () => {
  const view = (itemTemplate: unknown) => ({
    component: "FilterContainer",
    props: {
      items: { $state: "/entries" },
      itemTemplate,
    },
  });

  it("accepts a template with nested slots, row expressions, actions and label maps", () => {
    const spec = {
      view: view({
        component: "Card",
        slots: {
          header: [
            {
              component: "Badge",
              props: {
                label: {
                  $map: { $item: "status" },
                  labels: { active: "Active", pluginId: "Label" },
                  fallback: { $item: "status" },
                },
              },
            },
          ],
        },
        children: [
          {
            component: "Button",
            on: {
              click: { action: "invokeRuntime", params: { pluginId: "owner" } },
            },
          },
        ],
      }),
    };
    expect(pluginUiSpecSchema.safeParse(spec).success).toBe(true);
    expect(paths(spec)).toEqual([]);
  });

  it.each([
    [{ component: "UnknownWidget" }, "view.props.itemTemplate.component"],
    [
      {
        component: "Stack",
        slots: { header: [{ component: "UnknownWidget" }] },
      },
      "view.props.itemTemplate.slots.header[0].component",
    ],
    [
      {
        component: "Text",
        props: { content: { $map: "active", labels: ["Active"] } },
      },
      "view.props.itemTemplate.props.content.labels",
    ],
    [
      {
        component: "Text",
        props: { content: { $map: "active", labels: { active: 3 } } },
      },
      "view.props.itemTemplate.props.content.labels.active",
    ],
    [
      { component: "Text", props: { content: { $item: "/title" } } },
      "view.props.itemTemplate.props.content.$item",
    ],
  ])(
    "rejects malformed template %j in both schema and shared validation",
    (template, at) => {
      const spec = { view: view(template) };
      expect(pluginUiSpecSchema.safeParse(spec).success).toBe(false);
      expect(paths(spec)).toContain(at);
    },
  );

  it("rejects foreign bindings inside templates", () => {
    expect(
      paths({
        view: view({
          component: "Button",
          on: {
            click: { action: "invokeRuntime", params: { pluginId: "other" } },
          },
        }),
      }),
    ).toContain("view.props.itemTemplate.on.click.params.pluginId");
  });

  it("requires a template and state-backed items, and rejects removed item props", () => {
    for (const props of [
      { items: { $state: "/entries" } },
      { items: [], itemTemplate: { component: "Text" } },
      {
        items: { $state: "/entries" },
        itemTemplate: { component: "Text" },
        itemComponent: "Text",
        itemPropMap: {},
        itemLiteralProps: {},
      },
    ])
      expect(
        paths({ view: { component: "FilterContainer", props } }).length,
      ).toBeGreaterThan(0);
  });
});

describe("full-column view placement", () => {
  const valid = {
    id: "reader",
    label: "Reader",
    webview: { entry: "./reader.html" },
    bridge: "session",
  };
  it("accepts a session bridge webview", () => {
    expect(pluginUiSpecIssues(valid, "owner", "view")).toEqual([]);
  });
  it.each(["id", "label"])("requires %s", (field) => {
    const spec: Record<string, unknown> = { ...valid };
    delete spec[field];
    expect(pluginUiSpecIssues(spec, "owner", "view")).toContainEqual(
      expect.objectContaining({
        path: field,
        message: expect.stringContaining("contributes.ui.view"),
      }),
    );
  });
  it.each(["1reader", "Reader", "a".repeat(65)])("rejects view id %s", (id) => {
    expect(
      pluginUiSpecIssues({ ...valid, id }, "owner", "view").map(
        (issue) => issue.path,
      ),
    ).toContain("id");
  });
  it.each([
    "surfaces",
    "group",
    "groupLabel",
    "groupOrder",
    "shortLabel",
    "navTarget",
  ])("rejects routing field %s", (field) => {
    expect(
      pluginUiSpecIssues(
        {
          ...valid,
          [field]:
            field === "surfaces"
              ? ["panel"]
              : field === "groupOrder"
                ? 1
                : field === "navTarget"
                  ? "images"
                  : "x",
        },
        "owner",
        "view",
      ),
    ).toContainEqual({ path: field, message: "not valid in a view" });
  });
  it("restricts the bridge to a webview in the view placement", () => {
    expect(
      pluginUiSpecIssues(
        {
          id: "reader",
          label: "Reader",
          view: { component: "Text" },
          bridge: "session",
        },
        "owner",
        "view",
      ),
    ).toContainEqual(
      expect.objectContaining({
        path: "bridge",
        message: expect.stringContaining("webview"),
      }),
    );
    expect(pluginUiSpecIssues(valid, "owner", "right")).toContainEqual({
      path: "bridge",
      message: "bridge is only valid in contributes.ui.view",
    });
    expect(
      pluginUiSpecIssues({ view: { component: "Text" } }, "owner"),
    ).toEqual([]);
  });
});

describe("multi-file view authoring", () => {
  const spec = (root = "./ui/app", entry = "index.html") => ({
    id: "page",
    label: "Page",
    bridge: "session",
    webview: { root, entry },
  });
  it("allows package-relative roots and nested entries with the session bridge", () => {
    expect(pluginUiSpecIssues(spec(), "owner", "view")).toEqual([]);
    expect(
      pluginUiSpecIssues(spec("./ui/app/", "pages/two.html"), "owner", "view"),
    ).toEqual([]);
  });
  it.each(["..", "ui/../secret", "/ui", "C:/ui", "\\ui", ".", "./", ""])(
    "rejects root %s",
    (root) => {
      expect(pluginUiSpecIssues(spec(root), "owner", "view")).toContainEqual(
        expect.objectContaining({ path: "webview.root" }),
      );
    },
  );
  it.each([
    "../index.html",
    "/index.html",
    "C:/index.html",
    "x/../../index.html",
    "x\\index.html",
    "app.js",
  ])("rejects entry %s", (entry) => {
    expect(
      pluginUiSpecIssues(spec("ui", entry), "owner", "view"),
    ).toContainEqual(expect.objectContaining({ path: "webview.entry" }));
  });
  it.each(["right", "message"] as const)("rejects roots in %s", (slot) => {
    expect(pluginUiSpecIssues(spec(), "owner", slot)).toContainEqual({
      path: "webview.root",
      message: "webview.root is only valid in contributes.ui.view",
    });
  });
});

describe("session page capability declarations", () => {
  const page = {
    id: "reader",
    label: "Reader",
    bridge: "session",
    webview: { entry: "./page.html" },
    capabilities: [
      "submitAction",
      "submitInteraction",
      "invokeRuntime",
      "abortExecution",
      "openPanel",
    ],
  };
  it("accepts ordinary session pages and keeps the capabilities", () => {
    expect(pluginUiSpecIssues(page, "owner", "view")).toEqual([]);
    expect(pluginUiSpecSchema.parse(page).capabilities).toEqual(
      page.capabilities,
    );
  });
  it.each(["right", "message", "segment"] as const)(
    "refuses capabilities in %s",
    (slot) => {
      expect(
        pluginUiSpecIssues(page, "owner", slot).map((issue) => issue.path),
      ).toContain("capabilities");
    },
  );
  it.each([
    { capabilities: ["session"] },
    { capabilities: ["invokeCommand"] },
    { capabilities: ["submitAction", "submitAction"] },
    { capabilities: "submitAction" },
    { bridge: undefined },
    { webview: undefined, view: { component: "Text" } },
  ])("refuses malformed or misplaced capabilities %j", (change) => {
    expect(
      pluginUiSpecIssues({ ...page, ...change }, "owner", "view").some(
        (issue) => issue.path.startsWith("capabilities"),
      ),
    ).toBe(true);
  });
  it("accepts composer: false on a view", () => {
    expect(
      pluginUiSpecIssues({ ...page, composer: false }, "owner", "view"),
    ).toEqual([]);
    expect(
      pluginUiSpecSchema.parse({ ...page, composer: false }).composer,
    ).toBe(false);
  });
  it.each(["right", "message", "segment"] as const)(
    "refuses composer placement in %s",
    (slot) => {
      expect(
        pluginUiSpecIssues({ ...page, composer: false }, "owner", slot).map(
          (issue) => issue.path,
        ),
      ).toContain("composer");
    },
  );
  it.each([true, "main", ["composer"]])(
    "rejects composer: %j (only false is meaningful)",
    (composer) => {
      expect(
        pluginUiSpecIssues({ ...page, composer }, "owner", "view").map(
          (issue) => issue.path,
        ),
      ).toContain("composer");
    },
  );
});

describe("live session view widgets", () => {
  const view = (node: unknown) => ({
    id: "console",
    label: "Console",
    view: node,
  });
  const widget = (component: string, props?: Record<string, unknown>) => ({
    component,
    ...(props ? { props } : {}),
  });
  it("accepts one of each region and composer, including type aliases and slots", () => {
    expect(
      pluginUiSpecIssues(
        view({
          type: "Stack",
          slots: {
            body: [
              widget("SessionMessages"),
              widget("SessionMessages", { content: "pending" }),
              { type: "SessionComposer", props: {} },
              { type: "SessionSnapshotsButton" },
            ],
          },
        }),
        "community",
        "view",
      ),
    ).toEqual([]);
  });
  it.each([
    ["SessionMessages", { content: "raw" }, "view.props.content"],
    ["SessionMessages", { sessionId: "other" }, "view.props"],
    [
      "SessionMessages",
      { content: { $state: "/secret" } },
      "view.props.content",
    ],
    ["SessionComposer", { seatId: "host" }, "view.props"],
    ["SessionComposer", { action: "direct" }, "view.props"],
    ["SessionSnapshotsButton", { snapshotId: "any" }, "view.props"],
    ["SessionSnapshotsButton", { label: "Save" }, "view.props"],
  ])("rejects author-selected props for %s", (name, props, path) => {
    const issues = pluginUiSpecIssues(
      view(widget(name as string, props as Record<string, unknown>)),
      "community",
      "view",
    );
    expect(issues.map((issue) => issue.path)).toEqual([path]);
  });
  it.each(["right", "message", "segment"] as const)(
    "rejects session widgets in %s",
    (slot) => {
      const issues = pluginUiSpecIssues(
        { ...view(widget("SessionComposer")), match: { kind: "narration" } },
        "community",
        slot,
      );
      expect(issues).toContainEqual({
        path: "view.component",
        message:
          "SessionComposer is only available in a live declarative contributes.ui.view",
      });
    },
  );
  it.each([
    [
      { ...widget("SessionComposer"), repeat: { statePath: "/entries" } },
      "view.component",
    ],
    [
      {
        component: "Stack",
        repeat: { statePath: "/entries" },
        slots: { body: [{ type: "SessionMessages" }] },
      },
      "view.slots.body[0].type",
    ],
    [
      {
        component: "FilterContainer",
        props: {
          items: { $state: "/entries" },
          itemTemplate: {
            component: "Stack",
            children: [widget("SessionComposer")],
          },
        },
      },
      "view.props.itemTemplate.children[0].component",
    ],
  ])(
    "rejects multiplied live controls with the exact node path",
    (node, path) => {
      expect(pluginUiSpecIssues(view(node), "community", "view")).toEqual([
        { path, message: expect.stringContaining("cannot be repeated") },
      ]);
    },
  );
  it.each(["on", "watch"] as const)(
    "rejects %s bindings on SessionSnapshotsButton so no state change can open the dialog",
    (field) => {
      expect(
        pluginUiSpecIssues(
          view({
            ...widget("SessionSnapshotsButton"),
            [field]: {
              click: { action: "openSnapshots" },
            },
          }),
          "community",
          "view",
        ),
      ).toEqual([
        {
          path: `view.${field}`,
          message:
            "SessionSnapshotsButton only opens the host dialog from its own click; remove the action",
        },
      ]);
    },
  );
  it.each([
    [widget("SessionComposer"), { type: "SessionComposer" }, "SessionComposer"],
    [
      widget("SessionSnapshotsButton"),
      widget("SessionSnapshotsButton"),
      "SessionSnapshotsButton",
    ],
    [
      widget("SessionMessages"),
      widget("SessionMessages", { content: "story" }),
      "SessionMessages:story",
    ],
    [
      widget("SessionMessages", { content: "pending" }),
      widget("SessionMessages", { content: "pending" }),
      "SessionMessages:pending",
    ],
  ])("rejects duplicate live regions", (first, second, name) => {
    expect(
      pluginUiSpecIssues(
        view({ component: "Stack", children: [first, second] }),
        "community",
        "view",
      ),
    ).toEqual([
      {
        path: "view.children[1].component".replace(
          "component",
          "type" in second ? "type" : "component",
        ),
        message: `only one ${name} is allowed in a view`,
      },
    ]);
  });

  describe("Platform v2 UI mount slots", () => {
    it("validates settingsSection rules (sectionGroup, no webview, no session/secret sources)", () => {
      expect(
        pluginUiSpecIssues(
          {
            id: "accounts",
            label: "Accounts",
            sectionGroup: "plugins",
            dataSource: { source: "instance.data", namespace: "accounts" },
            view: {
              component: "Stack",
              children: [{ component: "Text", props: { content: "ok" } }],
            },
          },
          "owner",
          "settingsSection",
        ),
      ).toEqual([]);

      expect(
        pluginUiSpecIssues(
          {
            id: "bad-section",
            label: "Bad",
            sectionGroup: "unknown",
            dataSource: { source: "session.characters", namespace: "chars" },
            webview: { html: "<p>hi</p>" },
          },
          "owner",
          "settingsSection",
        ).map((issue) => issue.path),
      ).toEqual(
        expect.arrayContaining([
          "sectionGroup",
          "webview",
          "dataSource.source",
        ]),
      );

      expect(
        pluginUiSpecIssues(
          {
            id: "sec-secrets",
            label: "Secrets",
            sectionGroup: "advanced",
            dataSource: { source: "secrets.own", namespace: "keys" },
            view: { component: "Stack", children: [] },
          },
          "owner",
          "settingsSection",
        ).map((issue) => issue.path),
      ).toContain("dataSource.source");
    });

    it("validates appPage allows view or webview but rejects session/secret sources", () => {
      expect(
        pluginUiSpecIssues(
          {
            id: "dashboard",
            label: "Dashboard",
            webview: { root: "./ui", entry: "index.html" },
          },
          "owner",
          "appPage",
        ),
      ).toEqual([]);

      expect(
        pluginUiSpecIssues(
          {
            id: "bad-page",
            label: "Bad Page",
            dataSource: { source: "session.state", namespace: "state" },
            view: { component: "Stack", children: [] },
          },
          "owner",
          "appPage",
        ).map((issue) => issue.path),
      ).toContain("dataSource.source");
    });

    it("validates topbarStatus, composerAction, and messageAction micro-mounts", () => {
      expect(
        pluginUiSpecIssues(
          {
            id: "sync-badge",
            label: "Sync",
            statusAction: "check-sync",
            defaultStatus: { tone: "ok", text: "Synced" },
            pollIntervalSec: 30,
          },
          "owner",
          "topbarStatus",
        ),
      ).toEqual([]);

      expect(
        pluginUiSpecIssues(
          {
            id: "quick-roll",
            label: "Roll",
            icon: "sparkles",
            action: "roll-dice",
          },
          "owner",
          "composerAction",
        ),
      ).toEqual([]);

      // composerAction must specify exactly one target (action / command / openWindow)
      expect(
        pluginUiSpecIssues(
          {
            id: "ambiguous-action",
            label: "Both",
            icon: "sparkles",
            action: "roll",
            command: "roll",
          },
          "owner",
          "composerAction",
        ).length,
      ).toBeGreaterThan(0);

      expect(
        pluginUiSpecIssues(
          {
            id: "bookmark",
            label: "Bookmark",
            icon: "book-open",
            action: "save-note",
            roles: ["assistant"],
            kinds: ["story"],
          },
          "owner",
          "messageAction",
        ),
      ).toEqual([]);
    });

    it("enforces messageBelow display-only rules (no webview, no actions, no secrets)", () => {
      expect(
        pluginUiSpecIssues(
          {
            roles: ["assistant"],
            kinds: ["story"],
            maxHeight: 160,
            view: { component: "Text", props: { content: "Tag" } },
          },
          "owner",
          "messageBelow",
        ),
      ).toEqual([]);

      const badPaths = pluginUiSpecIssues(
        {
          webview: { html: "<p>no</p>" },
          dataSource: { source: "secrets.own", namespace: "k" },
          maxHeight: 20,
          view: {
            component: "Button",
            on: { click: { action: "invokeCommand", params: {} } },
          },
        },
        "owner",
        "messageBelow",
      ).map((issue) => issue.path);

      expect(badPaths).toEqual(
        expect.arrayContaining([
          "webview",
          "dataSource.source",
          "maxHeight",
          "view.component",
          "view.on",
        ]),
      );
    });

    it("enforces window bounds and instance-scoped dataSource isolation", () => {
      expect(
        pluginUiSpecIssues(
          {
            id: "notes-win",
            label: "Notes",
            windowScope: "session",
            defaultWidth: 420,
            defaultHeight: 360,
            view: { component: "Stack", children: [] },
          },
          "owner",
          "window",
        ),
      ).toEqual([]);

      expect(
        pluginUiSpecIssues(
          {
            id: "bad-instance-win",
            label: "Leak",
            windowScope: "instance",
            dataSource: { source: "session.characters", namespace: "chars" },
            view: { component: "Stack", children: [] },
          },
          "owner",
          "window",
        ).map((issue) => issue.path),
      ).toContain("dataSource.source");
    });

    it.each(["../escape.html", "/etc/passwd", "sub/../../escape.html"])(
      "rejects unsafe webview.entry %s even when webview.root is omitted",
      (entry) => {
        const spec = {
          id: "unsafe-webview",
          label: "Unsafe",
          webview: { entry },
        };
        expect(pluginUiSpecSchema.safeParse(spec).success).toBe(false);
        expect(paths(spec)).toContain("webview.entry");
      },
    );
  });
});
