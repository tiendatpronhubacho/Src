"""Install trusted infrastructure units; bot rollout is a separate operation."""
from pathlib import Path
import json
import subprocess

RELEASE = Path('/opt/deepseeknb/releases/20261009-all-tools')
SYSTEMD = Path('/etc/systemd/system')

network = f'''[Unit]
Description=DeepSeekNB isolated tools network
Requires=docker.service
After=docker.service
Before=deepseeknb-runtime.service

[Service]
Type=oneshot
ExecStart=/usr/bin/python3 {RELEASE}/deployment/tools-network.py
RemainAfterExit=yes
UMask=0077

[Install]
WantedBy=multi-user.target
'''
broker = f'''[Unit]
Description=DeepSeekNB isolated runtime broker
Requires=docker.service deepseeknb-tools-network.service
After=docker.service deepseeknb-tools-network.service

[Service]
Type=simple
User=root
Group=root
ExecStart=/usr/bin/python3 -B {RELEASE}/deployment/runtime-broker.py --max-active 3
Restart=on-failure
RestartSec=3
TimeoutStopSec=90
UMask=0077
LimitNOFILE=4096

[Install]
WantedBy=multi-user.target
'''
(SYSTEMD / 'deepseeknb-tools-network.service').write_text(network)
(SYSTEMD / 'deepseeknb-runtime.service').write_text(broker)
subprocess.run(['systemctl', 'daemon-reload'], check=True)
subprocess.run(['systemctl', 'enable', '--now', 'deepseeknb-tools-network.service', 'deepseeknb-runtime.service'], check=True, capture_output=True)
print(json.dumps({'toolInfrastructureInstalled': True}))
