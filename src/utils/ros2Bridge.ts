import type { TopicsOnly } from '../types/monitor'

const word = (v: unknown): string | null => (typeof v === 'string' && /^[A-Za-z0-9_.-]{1,64}$/.test(v) ? v : null)

/**
 * What the hello of a ROS 2 bridge says about it, or null for any other hello. The hello may come from another program, so a field
 * that is missing or not what the protocol says is null and then not shown. `source` alone decides: such a bridge never takes commands.
 */
export function topicsOnlyOf(hello: Record<string, unknown>): TopicsOnly | null {
  if (hello.source !== 'ros2') return null
  const { domain, path } = hello
  return {
    domain: typeof domain === 'number' && Number.isInteger(domain) && domain >= 0 && domain <= 232 ? domain : null,
    distro: word(hello.distro),
    rmw: word(hello.rmw),
    path: path === 'native' || path === 'rclpy' ? path : null,
  }
}

/** "Humble · domain 0": which ROS 2 the bridge reads, as far as it said so. */
export function ros2Name(t: TopicsOnly): string {
  const distro = t.distro ? t.distro[0].toUpperCase() + t.distro.slice(1) : ''
  return [distro, t.domain === null ? '' : `domain ${t.domain}`].filter(Boolean).join(' · ')
}
