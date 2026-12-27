// Visual and layout regression harness for real Paseo Team components.
// The HTML shell simulates Paseo host controls and RN layout. Supplement
// these offline checks with live `paseo plugin reload` verification.
// Node 22.18+: node scripts/screenshot-ui.mjs
// With explicit type stripping: node --experimental-strip-types scripts/screenshot-ui.mjs
import { execFile } from "node:child_process";
import {
  access,
  constants,
  mkdir,
  mkdtemp,
  readFile,
  rm,
  writeFile,
} from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { promisify, parseArgs } from "node:util";
import {
  applyLayoutWidth,
  collectText,
  createUiSandbox,
  findNodes,
  flushAsync,
} from "../tests/support/virtual-rn.ts";
import {
  AgentTreeSnapshotSchema,
  ConfigBundleSchema,
  listHistoryTreesRpc,
  getConfigBundleRpc,
  watchActiveTreesSubscription,
  watchConversationGraphSubscription,
} from "../shared/contracts.ts";
import { UI_TEXT } from "../shared/i18n.ts";

const sandbox = createUiSandbox({ defaultHovered: false });
// The sandbox registers Node hooks for TSX and the virtual host before import.
const { createElement } = await import("react");
const { TeamConfigView, SettingsTeamConfigSurface } =
  await import("../client/TeamConfigScreen.tsx");
const { ConversationTeamScreen, GlobalTeamGraphScreen } =
  await import("../client/TeamGraphPanel.tsx");
const { createPresetSwitcherPopover } =
  await import("../client/PresetSwitcherPopover.tsx");
const { createFreshCoordinatorPopover } =
  await import("../client/FreshCoordinatorPopover.tsx");
const { TeamKickoffBubble } = await import("../client/KickoffTimelineItem.tsx");
const { createCoordinatorHandoffCard, CoordinatorHandoffTimelineDataSchema } =
  await import("../client/HandoffTimelineItem.tsx");

const dark = {
  surface0: "#191B1B",
  surface1: "#202222",
  surface2: "#2C3030",
  border: "#353939",
  foreground: "#F3F5F5",
  foregroundMuted: "#ADB4B4",
  accent: "#78B4FF",
  accentForeground: "#102238",
  statusSuccess: "#6BCD95",
  statusWarning: "#F6B958",
  statusDanger: "#FF8185",
};
const light = {
  surface0: "#F8FAFC",
  surface1: "#FFFFFF",
  surface2: "#F1F5F9",
  border: "#CBD5E1",
  foreground: "#0F172A",
  foregroundMuted: "#475569",
  accent: "#2563EB",
  accentForeground: "#FFFFFF",
  statusSuccess: "#15803D",
  statusWarning: "#B45309",
  statusDanger: "#DC2626",
};

const scenes = [
  [
    "01-setup-normal-dark-zh",
    1280,
    ["预设", "附加提示词: 数据一致性", "代码审查 #2", "单独设置方案审查"],
  ],
  [
    "02-setup-normal-dark-en",
    1280,
    [
      "Instructions: Data consistency",
      "Follow Developer",
      "full-access",
      "Code Reviewer #2",
    ],
  ],
  [
    "03-setup-backups-light-zh",
    1280,
    ["备用 #1", "备用 #2", "添加备用模型", "全部审查员都在用开发者的模型"],
  ],
  [
    "04-setup-missing-compact-zh",
    390,
    ["尚未设置模型的角色", "预览模型建议", "开发者", "代码审查 #1"],
  ],
  [
    "05-setup-modal-picker-dark-zh",
    1280,
    ["选择模型 · 开发者", "codex/gpt-5.4", "claude/sonnet-4.6"],
  ],
  [
    "06-setup-modal-confirm-dark-en",
    1280,
    [
      "Review changes · Developer",
      "workspace-write → auto",
      "high → medium",
      "Confirm change",
    ],
  ],
  [
    "07-graph-3up-inspector-dark-zh",
    1280,
    ["3 路并行", "代码审查 #3", "会话标题", "进入对话"],
    [3],
  ],
  [
    "08-graph-splitpane-760-dark-zh",
    760,
    ["代码审查 #1", "代码审查 #2", "代码审查 #3"],
    [2, 1],
  ],
  [
    "09-graph-4up-chunked-dark-en",
    1280,
    ["4 parallel", "Code Reviewer #4", "DevOps"],
    [3, 1],
  ],
  [
    "10-graph-recovery-collapsed-dark-en",
    1280,
    ["Waiting to resume", "Show 5 earlier stages", "Quota refresh"],
  ],
  [
    "11-graph-parallel-light-zh",
    1280,
    ["2 路并行", "接口契约", "筛选面板", "代码审查"],
    [2],
  ],
  [
    "12-graph-compact-mobile-zh",
    390,
    ["代码审查 #1", "代码审查 #2", "进入对话", "会话标题"],
    [1, 1],
  ],
  [
    "13-center-running-dark-zh",
    1280,
    ["当前 (2)", "历史", "代码审查 #1", "发布前检查"],
    [3],
  ],
  [
    "14-center-history-light-zh",
    1280,
    ["历史 (24)", "导出审计记录", "修复分页边界", "已归档", "加载更多"],
  ],
  [
    "15-center-empty-dark-en",
    1280,
    ["No team sessions are running", "View history"],
  ],
  [
    "16-popover-preset-dark-zh",
    420,
    ["切换预设", "本对话已指定", "未配齐模型", "恢复跟随默认"],
  ],
  [
    "17-popover-fresh-dark-en",
    420,
    [
      "Start fresh coordinator",
      "Provider",
      "Model",
      "Thinking",
      "Mode",
      "Checklist is still being prepared.",
    ],
  ],
  [
    "18-timeline-items-dark-zh",
    860,
    [
      "/paseo-team",
      "展开参数",
      "收起",
      "主控已交接至备用模型标签页",
      "→",
      "打开新主控",
    ],
  ],
  [
    "19-center-history-dark-en",
    1280,
    ["History (24)", "Archived", "Load more", "Export audit log"],
  ],
  [
    "20-setup-modal-speed-light-zh",
    390,
    ["速度 · 开发者", "跟随宿主默认速度", "Normal", "Flex", "Fast", "额外费用"],
  ],
].map(([name, width, mustContainText, rows]) => {
  const [id, kind] = name.split("-");
  const popover = kind === "popover";
  const modal = name.includes("-modal-");
  const compact = width === 390;
  const appearance = name.includes("-light-") ? "light" : "dark";
  return {
    id,
    kind,
    file: name + ".png",
    width,
    height: popover ? 480 : compact ? 844 : kind === "timeline" ? 640 : 800,
    modal,
    popover,
    compact,
    lang: name.endsWith("-en") ? "en" : "zh",
    theme: { appearance, colors: appearance === "light" ? light : dark },
    mustContainText,
    rows,
  };
});

function provider(
  provider,
  label,
  modes,
  models,
  efforts = ["medium", "high"],
) {
  return {
    provider,
    label,
    ready: true,
    modes,
    models: models.map(([id, label], i) => ({
      id,
      label,
      fullId: provider + "/" + id,
      isDefault: i === 0,
      defaultThinkingId: efforts[0],
      thinkingOptions: efforts.map((id) => ({ id, label: id })),
    })),
  };
}

function configBundle({ id, lang }) {
  const zh = lang === "zh";
  const developer = {
    model: "codex/gpt-5.4",
    thinking: "high",
    speed: "priority",
    mode:
      id === "02" ? "full-access" : id === "06" ? "workspace-write" : undefined,
    focus: zh ? "数据一致性" : "Data consistency",
  };
  const reviewer = {
    model: "claude/sonnet-4.6",
    thinking: "high",
    mode: "read-only",
  };
  const second = { model: "gemini/pro", thinking: "medium", mode: "read-only" };
  if (id === "01" || id === "02")
    Object.assign(second, {
      model: "antigravity/gemini-4-carbon",
      mode: "auto-review",
    });
  const preset = {
    coordinatorFocus: zh
      ? "交付范围与回滚条件"
      : "Release scope and rollback criteria",
    developer,
    expert: { ...reviewer, model: "claude/opus-4.6" },
    codeReviewers: [
      {
        ...reviewer,
        focus: zh ? "并发与事务边界" : "Concurrency and transactions",
      },
      second,
    ],
    separatePlanReviewers: false,
    planReviewers: [reviewer, second],
  };
  if (id === "03") {
    developer.fallbacks = [reviewer, second];
    preset.codeReviewers = [reviewer, second].map((spec) => ({
      ...spec,
      model: developer.model,
    }));
  }
  const draft = {
    ...preset,
    developer: { model: "auto" },
    codeReviewers: [{ model: "auto" }, second],
  };
  const teams = { Team: id === "04" ? draft : preset };
  if (id === "16")
    Object.assign(teams, {
      Studio: draft,
      Review: { ...preset, codeReviewers: [reviewer] },
    });
  return ConfigBundleSchema.parse({
    config: {
      schemaVersion: 5,
      teams,
      default: "Team",
      projects: {},
      coordinatorFailover: {
        strategy: "handoff_then_wait",
        fallbacks: [reviewer],
        maxHandoffs: 3,
        triggerOnOverload: true,
      },
    },
    effectiveTeamName: "Team",
    providers: [
      ...(id === "01" || id === "02"
        ? [
            {
              ...provider(
                "antigravity",
                "Antigravity",
                ["auto-review"],
                [["gemini-4-carbon", "Gemini 4 Carbon"]],
              ),
              modeOptions: [{ id: "auto-review", label: "Auto-review" }],
            },
          ]
        : []),
      provider(
        "codex",
        "Codex",
        ["auto", "read-only", "workspace-write", "full-access"],
        [
          ["gpt-5.4", "GPT-5.4"],
          ["gpt-5.4-mini", "GPT-5.4 mini"],
        ],
      ),
      provider(
        "claude",
        "Claude",
        ["acceptEdits", "read-only"],
        [
          ["sonnet-4.6", "Sonnet 4.6"],
          ["opus-4.6", "Opus 4.6"],
        ],
      ),
      provider(
        "gemini",
        "Gemini",
        ["auto", "read-only"],
        [
          ["pro", "Gemini Pro"],
          ["flash", "Gemini Flash"],
        ],
        ["medium"],
      ),
    ],
  });
}

const workspaceId = "catalog";
const navigation = { openAgent() {} };
const timestamp = "2026-12-10T14:32:00";
function graph({ id, lang }, rootAgentId = "lead", title, history = false) {
  const zh = lang === "zh";
  const t = UI_TEXT[lang];
  const recovering = id === "10";
  const parallelDev = id === "11";
  const count = id === "09" ? 4 : id === "12" ? 2 : 3;
  const layers = [];
  function stage(role, label, stageTitle, tasks, running = false) {
    const layerId = role + "-" + layers.length;
    const status = running && !history ? "running" : "idle";
    const nodes = tasks.map(([task, modelBadge, scopeLabel], i) => ({
      agentId:
        role === "coordinator"
          ? rootAgentId
          : rootAgentId + "-" + layerId + "-" + i,
      parentAgentId: role === "coordinator" ? null : rootAgentId,
      workspaceId,
      label: tasks.length > 1 ? label + " #" + (i + 1) : label,
      role,
      title: task,
      status,
      modelBadge,
      scopeLabel,
      createdAt: timestamp,
      updatedAt: timestamp,
    }));
    layers.push({
      layerId,
      title:
        stageTitle +
        (nodes.length > 1 ? t.parallelLayerSuffix(nodes.length) : ""),
      nodes,
      status,
    });
  }
  const lead =
    title ??
    (zh
      ? "商品目录 · 为搜索结果增加多条件筛选"
      : "Catalog search · Combine filters across categories");
  const codex = "codex / GPT-5.4 · high";
  const sonnet = "claude / Sonnet 4.6 · high";
  const gemini = "gemini / Pro · medium";
  stage("coordinator", t.coordRoleTitle, t.coordRoleTitle, [
    [lead, "claude / Opus 4.6 · high"],
  ]);
  if (recovering) {
    for (const task of [
      "Trace query state",
      "Design filter schema",
      "Review the migration",
      "Index existing records",
      "Test query performance",
      "Review search results",
      "Validate mobile layout",
      "Verify saved filters",
    ]) {
      stage("developer", "Developer", task, [[task, codex]]);
    }
  } else {
    stage(
      "developer",
      t.devRoleTitle,
      t.sectionDeveloper,
      parallelDev
        ? [
            ["校验筛选参数与查询条件", codex, "接口契约"],
            ["实现筛选项和已选标签", sonnet, "筛选面板"],
          ]
        : [
            [
              zh
                ? "实现组合筛选与状态同步"
                : "Implement filter state and queries",
              codex,
            ],
          ],
      parallelDev,
    );
    const tasks = zh
      ? ["核查接口兼容性", "检查空结果和分页边界", "验证键盘操作与焦点顺序"]
      : [
          "Review API compatibility",
          "Check pagination boundaries",
          "Check keyboard navigation",
          "Review query performance",
        ];
    stage(
      "code-reviewer",
      zh ? "代码审查" : "Code Reviewer",
      t.sectionReview,
      tasks
        .slice(0, parallelDev ? 1 : count)
        .map((task, i) => [
          task,
          [sonnet, gemini, codex, "claude / Opus 4.6 · high"][i],
        ]),
      !parallelDev && id !== "09",
    );
    if (id === "09")
      stage(
        "devops",
        "DevOps",
        "Release checks",
        [["Validate the preview build", sonnet]],
        true,
      );
  }
  const nodes = layers.flatMap((l) => l.nodes);
  return AgentTreeSnapshotSchema.parse({
    rootAgentId,
    workspaceId,
    cwd: "/demo/catalog",
    title: lead,
    isTeamChat: true,
    layers,
    totalAgents: nodes.length,
    runningCount: nodes.filter((n) => n.status === "running").length,
    attentionCount: 0,
    createdAt: timestamp,
    updatedAt: timestamp,
    recovery: recovering
      ? {
          agentId: rootAgentId,
          phase: "waiting_reset",
          strategy: "wait_reset",
          reason: "Quota refresh pending. The task will resume automatically.",
          usedPct: 100,
          resetsAt: "2026-12-10T15:00:00",
          nextCheckAt: "2026-12-10T14:45:00",
          updatedAt: timestamp,
        }
      : undefined,
  });
}

async function press(label, index = 0) {
  const buttons = findNodes(
    sandbox.renderer.root,
    (n) =>
      n.type === "Pressable" &&
      !n.props.disabled &&
      (n.props.accessibilityLabel === label || collectText(n).includes(label)),
  );
  if (!buttons[index]) throw new Error("Missing enabled action: " + label);
  await buttons[index].props.onPress();
  await flushAsync();
  sandbox.renderer.rerender();
}

async function renderScene(scene) {
  sandbox.reset();
  const { id, kind, theme, compact, lang, width } = scene;
  sandbox.locale = lang === "zh" ? "zh-CN" : "en";
  const { renderer } = sandbox;
  const t = UI_TEXT[lang];
  const props = { theme, layout: { compact, platform: "web" }, navigation };
  const cwd = "/demo/setup-" + id;
  if (kind === "setup") {
    sandbox.rpcHandlers.set(getConfigBundleRpc.name, async () =>
      configBundle(scene),
    );
    if (id === "01")
      renderer.render(createElement(SettingsTeamConfigSurface, props));
    else if (id === "02")
      renderer.render(
        createElement(GlobalTeamGraphScreen, {
          ...props,
          params: { cwd, tab: "config" },
        }),
      );
    else if (id === "03") {
      renderer.render(
        createElement(ConversationTeamScreen, {
          ...props,
          params: { workspaceId, agentId: "lead" },
        }),
      );
      sandbox.emitSubscription(watchConversationGraphSubscription.name, {
        workspaceId,
        viewerAgentId: "lead",
        rootAgentId: "lead",
        tree: graph(scene),
      });
      renderer.rerender();
      await press(t.configureTeam);
      renderer.rerender();
    } else
      renderer.render(createElement(TeamConfigView, { theme, compact, cwd }));
    await flushAsync();
    renderer.rerender();
    if (id === "03")
      await press(t.devRoleTitle + " · " + t.roleFallbacksBtn(2));
    if (id === "20") {
      sandbox.listControls = async () => ({
        controls: [
          {
            key: "service_tier",
            type: "select",
            defaultValue: "default",
            choices: [
              { value: "default", label: "Normal" },
              { value: "flex", label: "Flex" },
              { value: "priority", label: "Fast" },
            ],
          },
        ],
      });
      await press(t.devRoleTitle + " · " + t.speedLabel);
      await flushAsync();
      renderer.rerender();
    } else if (scene.modal) await press("codex / GPT-5.4");
    if (id === "06") await press("Gemini Flash gemini/flash");
  } else if (kind === "graph") {
    const tree = graph(scene);
    const agentId = tree.rootAgentId;
    renderer.render(
      createElement(ConversationTeamScreen, {
        ...props,
        params: { workspaceId, agentId },
      }),
    );
    sandbox.emitSubscription(watchConversationGraphSubscription.name, {
      workspaceId,
      viewerAgentId: agentId,
      rootAgentId: agentId,
      tree,
    });
    renderer.rerender();
    if (id === "07" || id === "12") await press(t.codeRevRoleTitle(1));
  } else if (kind === "center") {
    const history = id === "14" || id === "19";
    const titles =
      lang === "zh"
        ? [
            "导出审计记录",
            "修复分页边界",
            "更新搜索索引",
            "校验商品价格",
            "迁移库存表",
            "检查访问权限",
            "补齐筛选测试",
            "优化商品详情",
            "同步分类目录",
            "检查发布脚本",
          ]
        : [
            "Export audit log",
            "Fix pagination boundaries",
            "Update search index",
            "Validate product prices",
            "Migrate inventory tables",
            "Review access controls",
            "Test catalog filters",
            "Optimize product details",
            "Sync categories",
            "Check release scripts",
          ];
    const items = titles.map((title, i) => ({
      ...graph(scene, "history-" + i, title, true),
      ...(i % 3 === 1 ? { archived: true, archivedAt: timestamp } : {}),
    }));
    if (history)
      sandbox.rpcHandlers.set(listHistoryTreesRpc.name, async () => ({
        trees: items,
        totalCount: 24,
        truncated: false,
        hasMore: true,
        nextCursor: timestamp + "|history-9",
      }));
    renderer.render(
      createElement(GlobalTeamGraphScreen, {
        ...props,
        params: { tab: history ? "history" : "running" },
      }),
    );
    const live =
      id === "15" ? [] : [graph(scene), graph(scene, "release", "发布前检查")];
    sandbox.emitSubscription(watchActiveTreesSubscription.name, {
      trees: [...live, items[0], items[2]],
    });
    renderer.rerender();
    if (history) {
      await flushAsync();
      renderer.rerender();
    }
    if (id === "13") await press(live[0].title);
  } else if (kind === "popover") {
    const client = {
      i18n: { locale: sandbox.locale },
      rpc: async (contract) => {
        if (contract.name !== getConfigBundleRpc.name)
          throw new Error("Unexpected RPC");
        return configBundle(scene);
      },
    };
    const getAgentMeta = (agentId) => ({
      agentId,
      cwd,
      teamOverride: "Studio",
      provider: "codex",
      model: "gpt-5.4",
      currentModeId: "auto",
      thinkingOptionId: "high",
    });
    const Popover =
      id === "16"
        ? createPresetSwitcherPopover({ client, getAgentMeta })
        : createFreshCoordinatorPopover({
            client,
            getAgentMeta,
            isRelaying: () => false,
            onStartRelay: async () => {
              throw new Error("Checklist is still being prepared.");
            },
          });
    renderer.render(
      createElement(Popover, {
        ...props,
        context: "agent",
        agentId: "lead",
        close() {},
      }),
    );
    await flushAsync();
    renderer.rerender();
    if (id === "17") {
      await press("Gemini");
      await press("Medium");
      await press(t.freshPopoverStartBtn);
    }
  } else {
    const kickoff = (goal) =>
      createElement(TeamKickoffBubble, {
        ...props,
        item: {
          data: {
            goal,
            teamName: "Studio",
            rawText: [
              "[Team Kickoff]",
              "Goal: " + goal,
              "Active Preset: Studio",
              "",
              "Developer: codex/gpt-5.4",
              "Reviewers: claude/sonnet-4.6, gemini/pro",
            ].join("\n"),
          },
        },
      });
    const Handoff = createCoordinatorHandoffCard({ onOpenTeamGraph() {} });
    const data = CoordinatorHandoffTimelineDataSchema.parse({
      direction: "from",
      reason: "quota",
      fromAgentId: "lead",
      toAgentId: "backup",
      workspaceId,
      fromModel: "claude/opus-4.6",
      toModel: "codex/gpt-5.4",
      handoffCount: 1,
      at: timestamp,
      preservedSubagents: [
        {
          agentId: "dev",
          role: "developer",
          status: "idle",
          title: "筛选面板",
        },
        {
          agentId: "review",
          role: "code-reviewer",
          status: "running",
          title: "接口兼容性",
        },
      ],
    });
    renderer.render([
      kickoff("为商品目录增加多条件筛选，保留用户上次的选择。"),
      kickoff("补齐分页和空结果测试，检查键盘操作与焦点顺序。"),
      createElement(Handoff, { ...props, item: { data } }),
    ]);
    await press(t.kickoffDetails, 1);
  }
  // Match the inner canvas after host padding, the 1080 cap and any
  // expanded session inset. Chrome independently checks this measurement.
  if (kind === "graph" || kind === "center") {
    const available =
      kind === "center"
        ? Math.min(width - 48, 1080) - 2 - 36
        : width - 2 * (compact ? 14 : 22);
    const canvasWidth = Math.min(available, 1080) - 2 * (compact ? 4 : 12);
    applyLayoutWidth(renderer.root, () => canvasWidth);
    renderer.rerender();
    if (findNodes(renderer.root, (n) => n.props.onLayout).length)
      scene.canvasWidth = canvasWidth;
  }
  return renderer.root;
}

/* Lucide SVG geometry (v0.562.0)
ISC License

Copyright (c) for portions of Lucide are held by Cole Bemis 2013-2023 as part of Feather (MIT). All other copyright (c) for Lucide are held by Lucide Contributors 2025.

Permission to use, copy, modify, and/or distribute this software for any
purpose with or without fee is hereby granted, provided that the above
copyright notice and this permission notice appear in all copies.

THE SOFTWARE IS PROVIDED "AS IS" AND THE AUTHOR DISCLAIMS ALL WARRANTIES
WITH REGARD TO THIS SOFTWARE INCLUDING ALL IMPLIED WARRANTIES OF
MERCHANTABILITY AND FITNESS. IN NO EVENT SHALL THE AUTHOR BE LIABLE FOR
ANY SPECIAL, DIRECT, INDIRECT, OR CONSEQUENTIAL DAMAGES OR ANY DAMAGES
WHATSOEVER RESULTING FROM LOSS OF USE, DATA OR PROFITS, WHETHER IN AN
ACTION OF CONTRACT, NEGLIGENCE OR OTHER TORTIOUS ACTION, ARISING OUT OF
OR IN CONNECTION WITH THE USE OR PERFORMANCE OF THIS SOFTWARE.

---

The MIT License (MIT) (for portions derived from Feather)

Copyright (c) 2013-2023 Cole Bemis

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.

*/
const icons = {
  AlertTriangle:
    '<path d="m21.73 18-8-14a2 2 0 0 0-3.48 0l-8 14A2 2 0 0 0 4 21h16a2 2 0 0 0 1.73-3"/><path d="M12 9v4"/><path d="M12 17h.01"/>',
  ArrowLeft: '<path d="m12 19-7-7 7-7"/><path d="M19 12H5"/>',
  ArrowRightLeft:
    '<path d="m16 3 4 4-4 4"/><path d="M20 7H4"/><path d="m8 21-4-4 4-4"/><path d="M4 17h16"/>',
  ArrowUpRight: '<path d="M7 7h10v10"/><path d="M7 17 17 7"/>',
  Bot: '<path d="M12 8V4H8"/><rect width="16" height="12" x="4" y="8" rx="2"/><path d="M2 14h2"/><path d="M20 14h2"/><path d="M15 13v2"/><path d="M9 13v2"/>',
  Brain:
    '<path d="M12 18V5"/><path d="M15 13a4.17 4.17 0 0 1-3-4 4.17 4.17 0 0 1-3 4"/><path d="M17.598 6.5A3 3 0 1 0 12 5a3 3 0 1 0-5.598 1.5"/><path d="M17.997 5.125a4 4 0 0 1 2.526 5.77"/><path d="M18 18a4 4 0 0 0 2-7.464"/><path d="M19.967 17.483A4 4 0 1 1 12 18a4 4 0 1 1-7.967-.517"/><path d="M6 18a4 4 0 0 1-2-7.464"/><path d="M6.003 5.125a4 4 0 0 0-2.526 5.77"/>',
  Check: '<path d="M20 6 9 17l-5-5"/>',
  ChevronDown: '<path d="m6 9 6 6 6-6"/>',
  ChevronRight: '<path d="m9 18 6-6-6-6"/>',
  ChevronsUpDown: '<path d="m7 15 5 5 5-5"/><path d="m7 9 5-5 5 5"/>',
  Clock: '<path d="M12 6v6l4 2"/><circle cx="12" cy="12" r="10"/>',
  Code2:
    '<path d="m18 16 4-4-4-4"/><path d="m6 8-4 4 4 4"/><path d="m14.5 4-5 16"/>',
  Compass:
    '<path d="m16.24 7.76-1.804 5.411a2 2 0 0 1-1.265 1.265L7.76 16.24l1.804-5.411a2 2 0 0 1 1.265-1.265z"/><circle cx="12" cy="12" r="10"/>',
  FileSearch:
    '<path d="M6 22a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h8a2.4 2.4 0 0 1 1.704.706l3.588 3.588A2.4 2.4 0 0 1 20 8v12a2 2 0 0 1-2 2z"/><path d="M14 2v5a1 1 0 0 0 1 1h5"/><circle cx="11.5" cy="14.5" r="2.5"/><path d="M13.3 16.3 15 18"/>',
  GripVertical:
    '<circle cx="9" cy="12" r="1"/><circle cx="9" cy="5" r="1"/><circle cx="9" cy="19" r="1"/><circle cx="15" cy="12" r="1"/><circle cx="15" cy="5" r="1"/><circle cx="15" cy="19" r="1"/>',
  History:
    '<path d="M3 12a9 9 0 1 0 9-9 9.75 9.75 0 0 0-6.74 2.74L3 8"/><path d="M3 3v5h5"/><path d="M12 7v5l4 2"/>',
  Info: '<circle cx="12" cy="12" r="10"/><path d="M12 16v-4"/><path d="M12 8h.01"/>',
  Layers:
    '<path d="M12.83 2.18a2 2 0 0 0-1.66 0L2.6 6.08a1 1 0 0 0 0 1.83l8.58 3.91a2 2 0 0 0 1.66 0l8.58-3.9a1 1 0 0 0 0-1.83z"/><path d="M2 12a1 1 0 0 0 .58.91l8.6 3.91a2 2 0 0 0 1.65 0l8.58-3.9A1 1 0 0 0 22 12"/><path d="M2 17a1 1 0 0 0 .58.91l8.6 3.91a2 2 0 0 0 1.65 0l8.58-3.9A1 1 0 0 0 22 17"/>',
  Loader:
    '<path d="M12 2v4"/><path d="m16.2 7.8 2.9-2.9"/><path d="M18 12h4"/><path d="m16.2 16.2 2.9 2.9"/><path d="M12 18v4"/><path d="m4.9 19.1 2.9-2.9"/><path d="M2 12h4"/><path d="m4.9 4.9 2.9 2.9"/>',
  Pencil:
    '<path d="M21.174 6.812a1 1 0 0 0-3.986-3.987L3.842 16.174a2 2 0 0 0-.5.83l-1.321 4.352a.5.5 0 0 0 .623.622l4.353-1.32a2 2 0 0 0 .83-.497z"/><path d="m15 5 4 4"/>',
  Play: '<path d="M5 5a2 2 0 0 1 3.008-1.728l11.997 6.998a2 2 0 0 1 .003 3.458l-12 7A2 2 0 0 1 5 19z"/>',
  Plus: '<path d="M5 12h14"/><path d="M12 5v14"/>',
  RefreshCw:
    '<path d="M3 12a9 9 0 0 1 9-9 9.75 9.75 0 0 1 6.74 2.74L21 8"/><path d="M21 3v5h-5"/><path d="M21 12a9 9 0 0 1-9 9 9.75 9.75 0 0 1-6.74-2.74L3 16"/><path d="M8 16H3v5"/>',
  RotateCcw:
    '<path d="M3 12a9 9 0 1 0 9-9 9.75 9.75 0 0 0-6.74 2.74L3 8"/><path d="M3 3v5h5"/>',
  ScanSearch:
    '<path d="M3 7V5a2 2 0 0 1 2-2h2"/><path d="M17 3h2a2 2 0 0 1 2 2v2"/><path d="M21 17v2a2 2 0 0 1-2 2h-2"/><path d="M7 21H5a2 2 0 0 1-2-2v-2"/><circle cx="12" cy="12" r="3"/><path d="m16 16-1.9-1.9"/>',
  Settings2:
    '<path d="M14 17H5"/><path d="M19 7h-9"/><circle cx="17" cy="17" r="3"/><circle cx="7" cy="7" r="3"/>',
  ShieldCheck:
    '<path d="M20 13c0 5-3.5 7.5-7.66 8.95a1 1 0 0 1-.67-.01C7.5 20.5 4 18 4 13V6a1 1 0 0 1 1-1c2 0 4.5-1.2 6.24-2.72a1.17 1.17 0 0 1 1.52 0C14.51 3.81 17 5 19 5a1 1 0 0 1 1 1z"/><path d="m9 12 2 2 4-4"/>',
  ShieldOff:
    '<path d="m2 2 20 20"/><path d="M5 5a1 1 0 0 0-1 1v7c0 5 3.5 7.5 7.67 8.94a1 1 0 0 0 .67.01c2.35-.82 4.48-1.97 5.9-3.71"/><path d="M9.309 3.652A12.252 12.252 0 0 0 11.24 2.28a1.17 1.17 0 0 1 1.52 0C14.51 3.81 17 5 19 5a1 1 0 0 1 1 1v7a9.784 9.784 0 0 1-.08 1.264"/>',
  Terminal: '<path d="M12 19h8"/><path d="m4 17 6-6-6-6"/>',
  Trash2:
    '<path d="M10 11v6"/><path d="M14 11v6"/><path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6"/><path d="M3 6h18"/><path d="M8 6V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2"/>',
  Users:
    '<path d="M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2"/><path d="M16 3.128a4 4 0 0 1 0 7.744"/><path d="M22 21v-2a4 4 0 0 0-3-3.87"/><circle cx="9" cy="7" r="4"/>',
  X: '<path d="M18 6 6 18"/><path d="m6 6 12 12"/>',
  Zap: '<path d="M13 2 3 14h8l-1 8 11-13h-9z"/>',
};

function escapeHtml(value) {
  return String(value ?? "")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}
function icon(name, size = 14, color = "currentColor") {
  if (!Object.hasOwn(icons, name))
    throw new Error("Unmapped Icon.name: " + name);
  return `<svg data-icon="${name}" width="${size}" height="${size}" viewBox="0 0 24 24" fill="none" stroke="${escapeHtml(color)}" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">${icons[name]}</svg>`;
}

const unitless = new Set([
  "flex",
  "flexGrow",
  "flexShrink",
  "opacity",
  "fontWeight",
  "zIndex",
  "WebkitLineClamp",
]);
function css(style, lines) {
  const rules = [];
  const flat = Array.isArray(style)
    ? Object.assign({}, ...style.flat(Infinity))
    : style;
  for (const [key, value] of Object.entries(flat ?? {})) {
    if (value == null) continue;
    const property = key.replace(/[A-Z]/g, (c) => "-" + c.toLowerCase());
    const formatted =
      typeof value === "number" && !unitless.has(key)
        ? value + "px"
        : Array.isArray(value)
          ? value.join(" ")
          : value;
    const axis = /^(padding|margin)-(horizontal|vertical)$/.exec(property);
    if (axis) {
      const sides =
        axis[2] === "horizontal" ? ["left", "right"] : ["top", "bottom"];
      for (const side of sides)
        rules.push(axis[1] + "-" + side + ":" + formatted);
    } else rules.push(property + ":" + formatted);
  }
  if (lines === 1)
    rules.push("white-space:nowrap;overflow:hidden;text-overflow:ellipsis");
  if (lines > 1)
    rules.push(
      "display:-webkit-box;-webkit-box-orient:vertical;overflow:hidden;-webkit-line-clamp:" +
        lines,
    );
  return escapeHtml(rules.join(";"));
}

function serialize(root, scene) {
  const portals = [];
  const label = (text, cls = "") =>
    `<div class="text ${cls}">${escapeHtml(text)}</div>`;
  function render(node, insideText = false) {
    if (typeof node === "string") return escapeHtml(node);
    if (!node) return "";
    const { type, props: p, children } = node;
    const content = children
      .map((child) => render(child, insideText || type === "Text"))
      .join("");
    const style = css(p.style, p.numberOfLines);
    switch (type) {
      case "Fragment":
        return content;
      case "Icon":
        return icon(p.name, p.size, p.color);
      case "View": {
        const marker = p.onLayout
          ? " data-canvas"
          : p.style?.height === 2 && p.style.width > 2
            ? " data-bus"
            : "";
        return `<div${marker} style="${style}">${content}</div>`;
      }
      case "Text": {
        const tag = insideText ? "span" : "div";
        return `<${tag} class="text" style="${style}">${content}</${tag}>`;
      }
      case "Pressable":
        return `<div role="${p.accessibilityRole ?? "button"}" aria-disabled="${!!p.disabled}" style="${style}">${content}</div>`;
      case "TextInput":
        return `<input readonly value="${escapeHtml(p.value)}" placeholder="${escapeHtml(p.placeholder)}" style="${style}">`;
      case "ScrollView":
        return `<div class="scroll" style="${style}"><div style="${css(p.contentContainerStyle)}">${content}</div></div>`;
      case "SettingsSection":
        return `<div class="section"><div class="head"><div class="caption">${label(p.title)}${p.info ? icon("Info", 13) : ""}</div>${render(node.trailing)}</div>${content}</div>`;
      case "SettingsCard":
        return `<div class="card">${content}</div>`;
      case "SettingsRow":
      case "SettingsSelect":
      case "SettingsSwitch": {
        let control = content;
        if (type === "SettingsSelect") {
          const option = p.options.find((o) => o.value === p.value);
          control = `<div class="select">${label(option?.label ?? p.value)}${icon("ChevronDown", 14, scene.theme.colors.foregroundMuted)}</div>`;
        }
        if (type === "SettingsSwitch")
          control = `<div class="switch ${p.value ? "on" : ""}"><div></div></div>`;
        return `<div class="setting"><div class="field">${label(p.label)}${p.hint ? label(p.hint, "hint") : ""}</div><div class="controls">${control}</div></div>`;
      }
      case "Modal":
        portals.push(
          `<div class="backdrop"><div role="dialog"><div class="head">${label(p.title)}${icon("X", 17)}</div>${content}</div></div>`,
        );
        return "";
      case "ModalContent":
        return `<div class="modal-body" style="${css(p.contentContainerStyle)}">${content}</div>`;
      default:
        throw new Error("Unmapped host component: " + type);
    }
  }
  const content = render(root);
  if (portals.length !== Number(scene.modal))
    throw new Error("Unexpected modal count: " + portals.length);
  return `<div id="scene" class="${scene.kind}">${content}</div>${portals.join("")}`;
}

function styles({ theme: { colors: c }, compact }) {
  return `
    * { box-sizing:border-box; border:0 solid ${c.border}; min-width:0; }
    body { margin:0; color:${c.foreground}; background:${c.surface0}; font:14px/1.35 -apple-system, BlinkMacSystemFont, "Segoe UI", Arial, "WenQuanYi Zen Hei", sans-serif; }
    div:not(.text) { display:flex; flex-direction:column; align-items:stretch; }
    div,svg,input { position:relative; flex-shrink:0; }
    .text { white-space:pre-wrap; overflow-wrap:anywhere; }
    input { font:inherit; }
    input::placeholder { color:${c.foregroundMuted}; }
    #scene { min-height:100vh; }
    .scroll { overflow:auto; min-height:0; }
    .section { gap:10px; }
    .section .head, .section .caption, .setting:not(.text), .select:not(.text), [role=dialog] .head {
      flex-direction:row; align-items:center; justify-content:space-between; gap:8px;
    }
    .section .head { padding:0 4px; min-height:26px; }
    .section .caption { color:${c.foregroundMuted}; font-size:12px; font-weight:500; }
    .card { overflow:hidden; border-width:1px; border-radius:9px; background:${c.surface1}; }
    .card > * + * { border-top-width:1px; }
    .setting:not(.text) { padding:16px; gap:16px; }
    .setting .field { flex:1; min-width:154px; gap:4px; }
    .hint { color:${c.foregroundMuted}; font-size:12px; line-height:17px; }
    .setting .controls { flex-shrink:1; max-width:100%; }
    .select:not(.text) { border-width:1px; border-radius:22px; padding:7px 15px; gap:18px; font-size:13px; align-self:flex-start; }
    .switch:not(.text) { width:36px; height:21px; border-radius:16px; background:${c.border}; padding:3px; align-self:flex-start; }
    .switch.on { background:${c.accent}; align-items:flex-end; }
    .switch.on > div { background:${c.accentForeground}; }
    .switch > div { width:15px; height:15px; border-radius:50%; background:${c.foreground}; }
    ${compact ? `.setting:not(.text) { flex-direction:column; align-items:stretch; padding:14px; gap:10px; } .setting .field { flex:auto; }` : ""}
    .backdrop:not(.text) { position:fixed; inset:0; background:rgba(0,0,0,.62); align-items:center; justify-content:center; }
    [role=dialog] { width:min(520px,94vw); max-height:88vh; border-width:1px; background:${c.surface1}; border-radius:16px; box-shadow:0 16px 60px #0005; }
    [role=dialog] .head { font-size:16px; font-weight:600; padding:18px 20px; border-bottom-width:1px; }
    [role=dialog] .modal-body { overflow:auto; flex-shrink:1; padding:18px 20px; }
    #scene.popover { align-items:center; justify-content:center; }
    .popover > div { border-radius:14px; box-shadow:0 0 0 1px ${c.border},0 10px 36px #0005; }
    #scene.timeline { padding:28px; gap:18px; justify-content:center; }
  `;
}

// Runs synchronously in Chrome after the complete, self-contained markup.
function measure(scene, errors) {
  const failures = [];
  const check = (pass, message) => {
    if (!pass) failures.push(message);
  };
  const all = (selector, root = document) =>
    Array.from(root.querySelectorAll(selector));
  const rect = (node) => node.getBoundingClientRect();
  const visible = (node) => {
    const box = rect(node);
    if (
      !box.width ||
      !box.height ||
      !node.checkVisibility({ opacityProperty: true, visibilityProperty: true })
    )
      return false;
    // Long pages grow for capture. Only fixed-height scrollports clip content.
    for (
      let parent = node.parentElement;
      parent;
      parent = parent.parentElement
    ) {
      if (getComputedStyle(parent).overflowY === "visible") continue;
      const clip = rect(parent);
      if (box.bottom <= clip.top || box.top >= clip.bottom) return false;
    }
    return true;
  };
  const { scrollWidth, scrollHeight } = document.documentElement;
  check(innerWidth === scene.width, "Unexpected viewport width " + innerWidth);
  check(scrollWidth <= innerWidth + 1, "Horizontal scroll: " + scrollWidth);
  const overflow = [];
  for (const node of all("body *")) {
    const box = rect(node);
    if ((box.left < -1 || box.right > innerWidth + 1) && visible(node)) {
      overflow.push({
        element: node.tagName,
        left: box.left,
        right: box.right,
        text: node.textContent.slice(0, 36),
      });
    }
  }
  check(!overflow.length, overflow.length + " elements outside viewport");
  const card = document.querySelector(".popover > div");
  const popoverHeight = card ? rect(card).height : null;
  if (scene.popover) {
    check(
      popoverHeight > 0 && popoverHeight <= 440,
      "Popover height " + popoverHeight,
    );
    check(
      card && card.scrollHeight <= card.clientHeight + 1,
      "Popover content exceeds the card",
    );
  }
  const surface = document.querySelector(
    scene.modal ? '[role="dialog"]' : "#scene",
  );
  const text = all(".text", surface).filter(visible);
  const landmarks = scene.mustContainText.map((value) => {
    const el =
      text.find((node) => node.textContent === value) ??
      text.find((node) => node.textContent.includes(value));
    check(!!el, "Missing landmark: " + value);
    return {
      text: value,
      width: el ? rect(el).width : 0,
      height: el ? rect(el).height : 0,
    };
  });

  let editorHeight = null;
  if (scene.kind === "setup") {
    const host = document.getElementById("scene");
    host.style.height = "100vh";
    const scroll = host.querySelector(".scroll");
    editorHeight = rect(scroll).height;
    check(
      editorHeight > 0 &&
        rect(scroll).bottom <= innerHeight + 1 &&
        Math.abs(editorHeight - rect(scroll.parentElement).height) <= 1,
      "Collapsed or overflowing editor",
    );
    host.style.height = "";
  }
  if (["01", "02"].includes(scene.id)) {
    for (const label of ["antigravity / Gemini 4 Carbon", "Auto-review"]) {
      const el = text.find((node) => node.textContent === label);
      check(
        el && el.clientWidth > 0 && el.scrollWidth <= el.clientWidth,
        "Missing or truncated: " + label,
      );
    }
  }
  if (["13", "15"].includes(scene.id))
    check(
      text.some(
        (el) =>
          el.textContent === (scene.id === "13" ? "历史" : "View history"),
      ),
      "Unexpected history count before opening",
    );
  if (["14", "19"].includes(scene.id)) {
    check(
      all('[data-icon="ArrowUpRight"]').length === 10,
      "Expected ten history rows",
    );
    const more = text
      .find(
        (el) =>
          el.textContent === (scene.id === "14" ? "加载更多" : "Load more"),
      )
      ?.closest('[role="button"]');
    check(
      more &&
        rect(more).width < 150 &&
        rect(more).height < 40 &&
        rect(more).top > rect(all('[data-icon="ArrowUpRight"]').at(-1)).bottom,
      "Missing compact history footer",
    );
  }

  const { accent, statusDanger } = scene.theme.colors;
  const rgb = (hex) =>
    "rgb(" +
    hex
      .slice(1)
      .match(/../g)
      .map((n) => parseInt(n, 16))
      .join(", ") +
    ")";
  const primaryColors = [rgb(accent), rgb(statusDanger)];
  const luminance = (color) => {
    const [r, g, b] = color
      .match(/[\d.]+/g)
      .map((n) => Number(n) / 255)
      .map((v) => (v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4));
    return 0.2126 * r + 0.7152 * g + 0.0722 * b;
  };
  const contrast = [];
  for (const button of all(
    '[role="button"]:not([aria-disabled="true"])',
    surface,
  ).filter(visible)) {
    const background = getComputedStyle(button).backgroundColor;
    if (!primaryColors.includes(background)) continue;
    for (const label of all(".text", button).filter(visible)) {
      const foreground = getComputedStyle(label).color;
      const a = luminance(background),
        b = luminance(foreground);
      const ratio = (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);
      check(ratio >= 3.5, "Low contrast: " + label.textContent);
      contrast.push({
        text: label.textContent,
        foreground,
        background,
        ratio: Number(ratio.toFixed(2)),
      });
    }
  }
  if (["04", "07", "10", "12", "17", "18"].includes(scene.id))
    check(contrast.length > 0, "Missing primary button");

  const canvas = surface.querySelector("[data-canvas]");
  const canvasWidth = canvas ? rect(canvas).width : null;
  if (scene.canvasWidth !== undefined)
    check(
      Math.round(canvasWidth) === scene.canvasWidth,
      "Canvas input differs from actual width " + canvasWidth,
    );
  const rowCounts = [],
    rowGaps = [],
    busWidths = [];
  if (scene.rows) {
    const role = scene.id === "11" ? "Code2" : "ScanSearch";
    const cards = all('svg[data-icon="' + role + '"]', canvas)
      .map((n) => n.closest('[role="button"]'))
      .filter(Boolean)
      .map(rect);
    const groups = Map.groupBy(cards, (box) => Math.round(box.top));
    const rows = Array.from(groups.values());
    if (!scene.compact)
      check(
        cards.every((card) => card.width === 288),
        "Desktop node width changed",
      );
    rowCounts.push(...rows.map((row) => row.length));
    check(
      rowCounts.join() === scene.rows.join(),
      "Unexpected rows: " + rowCounts,
    );
    const buses = all("[data-bus]", canvas).map(rect);
    busWidths.push(...buses.map((bus) => bus.width));
    const expected =
      scene.rows.length > 1 ? [] : scene.id === "11" ? [302, 302] : [600];
    check(
      busWidths.join() === expected.join(),
      "Unexpected rail widths: " + busWidths,
    );
    const center = (box) => box.left + box.width / 2;
    for (const row of rows) {
      check(
        Math.abs(
          (center(row[0]) + center(row.at(-1))) / 2 - center(rect(canvas)),
        ) <= 1,
        "Off-center row",
      );
    }
    for (const [index, bus] of buses.entries()) {
      const row = index === 0 ? rows[0] : rows.at(-1);
      check(
        Math.abs(bus.left - center(row[0])) <= 1 &&
          Math.abs(bus.right - center(row.at(-1))) <= 1 &&
          (index === 0 ? bus.bottom <= row[0].top : bus.top >= row[0].bottom),
        "Rail endpoints miss card centers",
      );
    }
    if (!scene.compact && rows.length > 1) {
      const stems = all("div", canvas)
        .map(rect)
        .filter((box) => box.width === 2 && box.height > 0);
      for (let i = 1; i < rows.length; i++) {
        const bottom = Math.max(...rows[i - 1].map((card) => card.bottom));
        const top = rows[i][0].top;
        rowGaps.push(top - bottom);
        check(Math.abs(top - bottom - 12) <= 1, "Unexpected parallel row gap");
        check(
          !stems.some((stem) => stem.bottom > bottom && stem.top < top),
          "Stem between peer rows",
        );
      }
    }
  }
  if (scene.id === "02") {
    const devops = text
      .find((node) => node.textContent === "DevOps")
      ?.closest(".setting");
    check(
      !!devops?.querySelector('[data-icon="ShieldOff"]') &&
        devops.textContent.includes("full-access"),
      "Missing inherited permission warning",
    );
  }
  if (scene.id === "03")
    check(
      text.filter((n) => n.textContent === "备用 #1").length === 1,
      "Duplicate backup label",
    );
  if (scene.id === "18")
    check(
      text.filter((n) => n.textContent === "→").length === 1,
      "Expected one transition arrow",
    );
  check(!errors.length, "Runtime error");
  return {
    errors,
    failures,
    scale: devicePixelRatio,
    viewport: [innerWidth, innerHeight],
    scrollWidth,
    scrollHeight,
    overflow,
    popoverHeight,
    editorHeight,
    landmarks,
    contrast,
    canvasWidth,
    rowCounts,
    rowGaps,
    busWidths,
  };
}

function html(scene, root) {
  const params = JSON.stringify(scene).replaceAll("<", "\\u003c");
  return `<!doctype html><html lang="${sandbox.locale}"><head><meta charset="utf-8">
    <script>const errors=[];window.onerror=msg=>errors.push(String(msg));window.onunhandledrejection=e=>errors.push(String(e.reason));</script>
    <style>${styles(scene)}</style></head>
    <body>${serialize(root, scene)}
    <script id="__ui_report__" type="application/json"></script>
    <script>
    const output=document.getElementById("__ui_report__");
    try { output.textContent=JSON.stringify((${measure.toString()})(${params},errors)); }
    catch(e){ output.textContent=JSON.stringify({errors:[...errors,e.message],failures:["Measurement failed"]}); }
    </script></body></html>`;
}

async function findChrome() {
  for (const candidate of [
    process.env.CHROME_PATH,
    "/usr/bin/google-chrome",
    "/usr/bin/google-chrome-stable",
    "/opt/google/chrome/google-chrome",
    "/usr/bin/chromium",
    "/usr/bin/chromium-browser",
  ]) {
    if (!candidate) continue;
    try {
      await access(candidate, constants.X_OK);
      return candidate;
    } catch {
      /* Try the next installation. */
    }
  }
  throw new Error(
    "Chrome not found. Set CHROME_PATH to a Chrome or Chromium executable.",
  );
}

const runFile = promisify(execFile);
async function capture(scene, chrome, tmp, out) {
  const page = path.join(tmp, "scene.html");
  const root = await renderScene(scene);
  await writeFile(page, html(scene, root));
  // Normal Chrome enforces a 500px minimum width and subtracts toolbar
  // height. Fullscreen avoids both. Chrome scales screen coordinates once
  // for the display and again for the viewport. Check both passes in-page.
  // Use the same DPR during measurement and capture: fractional borders
  // and font metrics otherwise move the bottom of long pages by a few px.
  async function run(height, ...args) {
    const scale = 2;
    const factor = scale * scale;
    const { stdout } = await runFile(
      chrome,
      [
        "--start-fullscreen",
        "--screen-info={" + scene.width * factor + "x" + height * factor + "}",
        "--force-device-scale-factor=" + scale,
        "--dump-dom",
        "--headless=new",
        "--no-sandbox",
        "--disable-gpu",
        "--hide-scrollbars",
        "--disable-background-networking",
        "--no-first-run",
        "--disable-extensions",
        "--no-default-browser-check",
        "--user-data-dir=" + path.join(tmp, "profile"),
        "--window-size=" + scene.width + "," + height,
        ...args,
        pathToFileURL(page).href,
      ],
      { timeout: 15_000, killSignal: "SIGKILL", maxBuffer: 8 * 1024 * 1024 },
    );

    const json = stdout.match(
      /<script id="__ui_report__" type="application\/json">([\s\S]*?)<\/script>/,
    )?.[1];
    if (!json) throw new Error("Chrome returned no layout measurements");
    const report = JSON.parse(json);
    if (report.viewport?.[1] !== height || report.scale !== scale)
      report.failures.push("Viewport height or pixel scale mismatch");
    return report;
  }
  const report = await run(scene.height);
  if (report.failures.length || report.errors.length) return report;
  const height =
    scene.modal || scene.popover
      ? scene.height
      : Math.min(3600, Math.max(scene.height, report.scrollHeight));
  // Never count a stale PNG as a successful capture.
  const target = path.join(tmp, scene.file);
  const captured = await run(height, "--screenshot=" + target);
  if (
    !scene.modal &&
    !scene.popover &&
    height < 3600 &&
    captured.scrollHeight > height + 1
  )
    captured.failures.push("Full page cut off");
  if (captured.failures.length || captured.errors.length) return captured;
  const png = await readFile(target);
  captured.pixels = [png.readUInt32BE(16), png.readUInt32BE(20)];
  if (
    png.toString("ascii", 1, 4) !== "PNG" ||
    captured.pixels[0] !== scene.width * 2 ||
    captured.pixels[1] !== height * 2
  )
    throw new Error("Invalid PNG dimensions: " + captured.pixels);
  await writeFile(path.join(out, scene.file), png);
  return {
    ...captured,
    editorHeight: report.editorHeight,
    measuredHeight: report.scrollHeight,
  };
}

async function main() {
  const { values } = parseArgs({ options: { "out-dir": { type: "string" } } });
  const out = path.resolve(
    values["out-dir"] ||
      process.env.PASEO_UI_SCREENSHOT_DIR ||
      path.join(os.tmpdir(), "paseo-team-ui-screenshots"),
  );
  const chrome = await findChrome();
  await mkdir(out, { recursive: true });
  const tmp = await mkdtemp(path.join(os.tmpdir(), "paseo-ui-"));
  const results = [];
  try {
    for (const scene of scenes) {
      let report;
      try {
        report = await capture(scene, chrome, tmp, out);
      } catch (e) {
        const message = e.cmd
          ? "Chrome failed: " + (e.signal ?? e.code)
          : e.message;
        report = { errors: [message], failures: ["Capture failed"] };
      }
      const pass = !report.errors.length && !report.failures.length;
      results.push({ file: scene.file, pass, ...report });
      console.log(
        pass ? "PASS" : "FAIL",
        scene.file,
        pass ? report.pixels.join("×") : JSON.stringify(report),
      );
    }
    const passed = results.filter((r) => r.pass).length;
    await writeFile(
      path.join(out, "report.json"),
      JSON.stringify(
        { passed, total: results.length, scenes: results },
        null,
        2,
      ) + "\n",
    );
    console.log(passed + "/" + results.length + " PASS");
    if (passed !== scenes.length) process.exitCode = 1;
  } finally {
    sandbox.renderer.unmount();
    await rm(tmp, { recursive: true, force: true, maxRetries: 3 });
  }
}
await main();
