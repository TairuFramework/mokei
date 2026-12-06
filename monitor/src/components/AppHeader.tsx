import { Anchor, Badge, Group, Image, Title } from '@mantine/core'
import { Link } from '@tanstack/react-router'

import { useInbox } from '../flow/useInbox.js'

const links = [
  { label: 'Traces', to: '/traces' },
  { label: 'Flows', to: '/flows' },
  { label: 'Inbox', to: '/inbox' },
].map((link) => ({ ...link, activeOptions: { exact: link.to === '/' } }))

const logoStyle = { border: '2px solid white', borderRadius: 20 }

const activeLinkProps = { style: { fontWeight: 700 } }

export function AppHeader() {
  const { items } = useInbox()
  return (
    <Group px="md" h="100%" justify="space-between">
      <Group gap="sm">
        <Image src="/logo.svg" alt="Mokei logo" h={40} w={40} style={logoStyle} />
        <Title c="white" order={3}>
          Mokei Monitor
        </Title>
      </Group>
      <Group component="nav" aria-label="Main navigation">
        {links.map(({ label, to, activeOptions }) => (
          <Anchor
            key={to}
            component={Link}
            to={to}
            c="white"
            activeProps={activeLinkProps}
            activeOptions={activeOptions}>
            {label}
            {label === 'Inbox' ? (
              <Badge ml="xs" size="sm" aria-label={`${items.length} pending items`}>
                {items.length}
              </Badge>
            ) : null}
          </Anchor>
        ))}
      </Group>
    </Group>
  )
}
