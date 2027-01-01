"""配置工具容器的公网出口；不把服务器地址或凭据写入源码。"""
import ipaddress
import json
import subprocess

NETWORK = "deepseeknb-tools"
BRIDGE = "br-dsh-tools"
RELAY_PORTS = [24081, 24082]


def run(*arguments):
    return subprocess.run(arguments, check=True, capture_output=True, text=True).stdout


def ensure_network():
    result = subprocess.run(["docker", "network", "inspect", NETWORK], capture_output=True, text=True)
    if result.returncode:
        run("docker", "network", "create", "--driver", "bridge", "--opt",
            "com.docker.network.bridge.name=" + BRIDGE, "--opt",
            "com.docker.network.bridge.enable_icc=false", NETWORK)
    info = json.loads(run("docker", "network", "inspect", NETWORK))[0]
    if info["Driver"] != "bridge" or info.get("EnableIPv6"):
        raise RuntimeError("Unexpected container network")
    if info.get("Options", {}).get("com.docker.network.bridge.name") != BRIDGE:
        raise RuntimeError("Unexpected container bridge")
    config = info["IPAM"]["Config"][0]
    return str(ipaddress.IPv4Address(config["Gateway"]))


def prepare_chain(table, chain):
    subprocess.run(["iptables", "-w", "-t", table, "-N", chain], capture_output=True)
    run("iptables", "-w", "-t", table, "-F", chain)


def rule(chain, *parts):
    run("iptables", "-w", "-A", chain, *parts)


def hook(parent, chain, *match):
    check = subprocess.run(["iptables", "-w", "-C", parent, *match, "-j", chain], capture_output=True)
    if check.returncode:
        run("iptables", "-w", "-I", parent, "1", *match, "-j", chain)


def configure():
    gateway = ensure_network()
    prepare_chain("filter", "DSH-TOOLS-INPUT")
    for port in RELAY_PORTS:
        rule("DSH-TOOLS-INPUT", "-d", gateway, "-p", "tcp", "--dport", str(port), "-j", "ACCEPT")
    rule("DSH-TOOLS-INPUT", "-j", "DROP")
    hook("INPUT", "DSH-TOOLS-INPUT", "-i", BRIDGE)

    prepare_chain("filter", "DSH-TOOLS-EGRESS")
    # 同一桥上的租户不能相互访问；禁内网、宿主、回环、链路本地及元数据。
    rule("DSH-TOOLS-EGRESS", "-m", "addrtype", "--dst-type", "LOCAL", "-j", "DROP")
    for destination in ["0.0.0.0/8", "10.0.0.0/8", "100.64.0.0/10", "127.0.0.0/8",
                        "169.254.0.0/16", "172.16.0.0/12", "192.168.0.0/16",
                        "198.18.0.0/15", "224.0.0.0/4", "240.0.0.0/4"]:
        rule("DSH-TOOLS-EGRESS", "-d", destination, "-j", "DROP")
    rule("DSH-TOOLS-EGRESS", "-j", "RETURN")
    hook("DOCKER-USER", "DSH-TOOLS-EGRESS", "-i", BRIDGE)

    # 防止外网直接调用代理；同主机管理探针可用 loopback。
    prepare_chain("filter", "DSH-TOOLS-PROXY")
    rule("DSH-TOOLS-PROXY", "-i", "lo", "-j", "ACCEPT")
    rule("DSH-TOOLS-PROXY", "-i", BRIDGE, "-d", gateway, "-j", "ACCEPT")
    rule("DSH-TOOLS-PROXY", "-j", "DROP")
    for port in RELAY_PORTS:
        hook("INPUT", "DSH-TOOLS-PROXY", "-p", "tcp", "--dport", str(port))
    print(json.dumps({"toolsNetworkReady": True, "publicEgressOnly": True,
                      "privateAndHostAccessBlocked": True, "modelProxyRestricted": True}))


if __name__ == "__main__":
    configure()
