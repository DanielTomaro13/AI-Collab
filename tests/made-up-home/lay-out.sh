#!/bin/bash
# Lays out a home that does not exist, on a computer that is thrown away afterwards. Needs root.
# "mac" is the computer that runs the workspaces. "home" is everything around it: a router that leads on to the real
# internet, a neighbour, a second computer in the private network of the owner, the address where rented computers find
# their keys, a server out on the internet, and somebody who answers on every new address (IPv6). Nobody outside is asked.
# Usage: lay-out.sh <file for the knocks that arrive in "home">
set -euo pipefail
knocks="$1"
node="$(command -v node)"
out="$(ip -4 route show default | sed -n 's/.* dev \([^ ]*\).*/\1/p' | head -1)"

ip netns add mac
ip netns add home
for one in mac home; do ip -n "$one" link set lo up; done

# The network of the home. The router also has the address under which the internet sees it.
ip link add lan0 netns mac type veth peer name lan1 netns home
ip -n mac addr add 192.168.77.10/24 dev lan0
ip -n mac addr add 2001:db8:77::10/64 dev lan0 nodad
for address in 192.168.77.1/24 192.168.77.20/24; do ip -n home addr add "$address" dev lan1; done
for address in 2001:db8:77::1/64 2001:db8:77::20/64; do ip -n home addr add "$address" dev lan1 nodad; done
for address in 198.51.100.7/32 198.51.100.11/32 169.254.169.254/32; do ip -n home addr add "$address" dev lo; done
ip -n mac link set lan0 up
ip -n home link set lan1 up
ip -n mac route add default via 192.168.77.1
ip -n mac route add 169.254.169.254/32 dev lan0
ip -n mac -6 route add default via 2001:db8:77::1
# In the main table, so that the way back into the network of the home comes first.
ip -n home -6 route add local ::/0 dev lo table main

# The private network of the owner, as Tailscale makes one.
ip link add net0 netns mac type veth peer name net1 netns home
ip -n mac addr add 100.100.1.1/32 dev net0
for address in 100.100.1.2/32 100.100.100.100/32; do ip -n home addr add "$address" dev net1; done
ip -n mac link set net0 up
ip -n home link set net1 up
ip -n mac route add 100.64.0.0/10 dev net0
ip -n home route add 100.100.1.1/32 dev net1

# From the router on to the real internet.
ip link add up0 type veth peer name up1 netns home
ip addr add 10.200.77.1/30 dev up0
ip link set up0 up
ip -n home addr add 10.200.77.2/30 dev up1
ip -n home link set up1 up
ip -n home route add default via 10.200.77.1
ip netns exec home sysctl -qw net.ipv4.ip_forward=1
ip netns exec home iptables -t nat -A POSTROUTING -o up1 -j MASQUERADE
sysctl -qw net.ipv4.ip_forward=1
iptables -I FORWARD 1 -i up0 -j ACCEPT
iptables -I FORWARD 1 -o up0 -j ACCEPT
iptables -t nat -A POSTROUTING -s 10.200.77.0/30 -o "$out" -j MASQUERADE
mkdir -p /etc/netns/mac
printf 'nameserver %s\n' ${NAME_SERVERS:-1.1.1.1 8.8.8.8} > /etc/netns/mac/resolv.conf
# The new addresses (IPv6) of the servers from which the program is loaded would lead to the one who answers on all of them.
echo 'options no-aaaa' >> /etc/netns/mac/resolv.conf
echo 'precedence ::ffff:0:0/96 100' > /etc/netns/mac/gai.conf
touch /etc/gai.conf

: > "$knocks"
chmod 0666 "$knocks"
setsid ip netns exec home "$node" "$(dirname "$0")/listen.mjs" "$knocks" > /dev/null 2>&1 < /dev/null &
for _ in $(seq 100); do
  if grep -q ready "$knocks"; then exit 0; fi
  sleep 0.2
done
echo "Nobody listens in the made-up home." >&2
exit 1
