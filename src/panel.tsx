import {
  atom,
  Badge,
  Button,
  Callout,
  Card,
  Code,
  EmptyState,
  Heading,
  IconButton,
  List,
  ListItem,
  plugin,
  read,
  RelativeTime,
  Row,
  Select,
  set,
  Spinner,
  Stack,
  Text,
  type PanelContext,
} from 'orca'
import type { AgentTarget, MineDesignState, WorkspaceDoc } from './protocol.ts'

const stateAtom = atom<MineDesignState | null>(null)
const busyAtom = atom<boolean>(false)
const errorAtom = atom<string | null>(null)

async function runAction(task: () => Promise<MineDesignState>): Promise<void> {
  set(busyAtom, true)
  set(errorAtom, null)
  try {
    const next = await task()
    set(stateAtom, next)
    set(errorAtom, next.lastError ?? null)
  } catch (error) {
    set(errorAtom, error instanceof Error ? error.message : String(error))
  } finally {
    set(busyAtom, false)
  }
}

function refresh(): void {
  void runAction(() => plugin.request('mdn.refresh'))
}

function openBrowser(doc?: WorkspaceDoc): void {
  void runAction(() =>
    plugin.request(
      'mdn.openBrowser',
      doc ? { path: doc.path, kind: doc.kind, title: doc.title } : undefined,
    ),
  )
}

function restartCompanion(): void {
  void runAction(() => plugin.request('mdn.restartCompanion'))
}

function selectTarget(targetId: string): void {
  void runAction(() => plugin.request('mdn.setTarget', { targetId }))
}

function formatTargetLabel(target: AgentTarget): string {
  const kindTag = target.kind === 'chat' ? 'Chat' : 'Term'
  const agentTag = target.agent ? ` · ${target.agent}` : ''
  return `${target.title} (${kindTag}${agentTag})`
}

export function setup(ctx: PanelContext): void {
  ctx.subscriptions.push(
    plugin.on('mdn.state', (next) => {
      set(stateAtom, next)
      set(errorAtom, next.lastError ?? null)
    }),
  )
  void runAction(() => plugin.request('mdn.getState'))
}

export default function Panel() {
  const state = read(stateAtom)
  const busy = read(busyAtom)
  const errorText = read(errorAtom)

  if (!state) {
    return (
      <Stack gap="md">
        <Row justify="between" align="center">
          <Heading level={2}>MineDesign</Heading>
          <Spinner label="Loading MineDesign status" />
        </Row>
        <Text muted size="sm">
          Checking local MineDesign installation and Orca bridge...
        </Text>
      </Stack>
    )
  }

  if (!state.installed) {
    return (
      <Stack gap="md">
        <Row justify="between" align="center">
          <Row gap="xs" align="center">
            <Heading level={2}>MineDesign</Heading>
            <Badge tone="warning">Not Installed</Badge>
          </Row>
          <IconButton
            icon="refresh"
            label="Refresh status"
            variant="ghost"
            size="sm"
            disabled={busy}
            onPress={refresh}
          />
        </Row>
        <EmptyState
          icon="layers"
          title="Local MineDesign not found"
          description={state.installReason ?? 'Install MineDesign first, then refresh.'}
        >
          <Code block>npx @vontean/minedesign plugin install</Code>
          <Button variant="solid" icon="refresh" disabled={busy} onPress={refresh}>
            Retry Detection
          </Button>
        </EmptyState>
      </Stack>
    )
  }

  const badgeTone = state.companionRunning
    ? state.sseClients > 0
      ? 'success'
      : 'accent'
    : 'neutral'
  const badgeText = state.companionRunning
    ? state.sseClients > 0
      ? 'Live'
      : 'Running'
    : 'Ready'

  const targetOptions = [
    { value: 'auto', label: 'Auto (last caller / active agent)' },
    ...state.targets.map((target) => ({
      value: target.id,
      label: formatTargetLabel(target),
    })),
  ]

  const latestDelivery = state.recentDeliveries[0] ?? null
  const workspaceText = state.workspace ? `Works: ${state.workspace}` : undefined
  const targetDescription = state.effectiveTarget
    ? `Active target: ${state.effectiveTarget.label} (${state.effectiveTarget.kind})`
    : 'No active Orca chat or terminal detected'

  return (
    <Stack gap="md">
      <Row justify="between" align="center">
        <Row gap="xs" align="center">
          <Heading level={2}>MineDesign</Heading>
          <Badge tone={badgeTone}>{badgeText}</Badge>
        </Row>
        <IconButton
          icon="refresh"
          label="Refresh status"
          variant="ghost"
          size="sm"
          disabled={busy}
          onPress={refresh}
        />
      </Row>

      {errorText ? (
        <Callout tone="danger" title="Operation Notice">
          {errorText}
        </Callout>
      ) : null}

      <Card title="Split Browser Canvas" description={workspaceText}>
        <Stack gap="sm">
          <Row gap="xs" wrap>
            <Button
              variant="solid"
              tone="accent"
              icon="open-external"
              disabled={busy}
              onPress={() => openBrowser()}
            >
              {state.sseClients > 0 ? 'Focus MineDesign Split' : 'Open in Split Browser'}
            </Button>
            <Button
              variant="outline"
              icon="refresh"
              disabled={busy}
              onPress={restartCompanion}
            >
              Restart Companion
            </Button>
          </Row>
          {state.currentDoc ? (
            <Text size="xs" muted>
              Active: <Code>{state.currentDoc.title ?? state.currentDoc.path}</Code>
            </Text>
          ) : null}
        </Stack>
      </Card>

      <Card title="Send to chat Target" description={targetDescription}>
        <Stack gap="xs">
          <Select
            label="Send to chat target"
            labelHidden
            value={state.selectedTargetId}
            options={targetOptions}
            disabled={busy}
            onChange={selectTarget}
          />
          {latestDelivery ? (
            <Text size="xs" tone={latestDelivery.ok ? 'success' : 'danger'}>
              {latestDelivery.ok ? 'Sent' : 'Failed'} to {latestDelivery.targetLabel} ·{' '}
              <RelativeTime at={latestDelivery.at} format="short" />
            </Text>
          ) : null}
        </Stack>
      </Card>

      <Stack gap="xs">
        <Row justify="between" align="center">
          <Heading level={3}>Works ({state.docs.length})</Heading>
          {state.version ? (
            <Text size="xs" muted>
              v{state.version}
            </Text>
          ) : null}
        </Row>

        {state.docs.length === 0 ? (
          <EmptyState
            icon="folder"
            title="No MineDesign works yet"
            description="Create a design or design system via an agent, or place works in ~/MineDesign."
          />
        ) : (
          <List label="MineDesign works">
            {state.docs.map((doc) => (
              <ListItem
                key={`${doc.kind}:${doc.path}`}
                title={doc.title}
                description={doc.kind === 'design-system' ? 'Design System' : 'Design'}
                icon={doc.kind === 'design-system' ? 'blocks' : 'layers'}
                current={
                  state.currentDoc?.path === doc.path && state.currentDoc?.kind === doc.kind
                }
                disabled={busy}
                onPress={() => openBrowser(doc)}
              />
            ))}
          </List>
        )}
      </Stack>
    </Stack>
  )
}
