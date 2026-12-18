"""Offline receiver integration: run with the installed Hermes venv and source path.

Creates only temporary state. No model, live bot, Cockpit token or approval is used.
"""
import asyncio
import base64
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
import time
from types import SimpleNamespace
from unittest.mock import AsyncMock, MagicMock, patch

from cockpit_wake import Outbox, signed_headers


def check_tool_surface(config):
    from agent.agent_init import _inject_context_engine_tools, _load_tools
    from agent.memory_manager_tools import memory_provider_tools_enabled
    from tools.mcp_tool_registration import _register_server_tools
    from tools.registry import registry

    names = config['mcp_servers']['cockpit-followup']['tools']['include']
    if len(sys.argv) == 3:
        schemas = json.loads(Path(sys.argv[2]).read_text())
    else:
        module = Path(__file__).resolve().parents[2] / 'src/mcp-tools.js'
        schemas = json.loads(subprocess.check_output([shutil.which('node') or '/opt/homebrew/bin/node',
            '-e', 'process.stdout.write(JSON.stringify(require(process.argv[1]).TOOLS))', str(module)]))
    Path(os.environ['HERMES_HOME'], 'config.yaml').write_text(json.dumps(config))
    # Real MCP registration/filtering, with no connected server or invoked handler.
    server = SimpleNamespace(name='cockpit-followup', tool_timeout=30,
        initialize_result=SimpleNamespace(capabilities=SimpleNamespace(resources={}, prompts={})),
        _tools=[SimpleNamespace(**schema) for schema in schemas])
    with patch('tools.mcp_tool_registration._make_check_fn', return_value=lambda: True), \
            patch('tools.mcp_tool_registration._write_schema_cache'):
        registered = _register_server_tools(server.name, server, config['mcp_servers'][server.name])
    expected = {'mcp__cockpit_followup__' + name for name in names}
    assert set(registered) == expected, registered
    forbidden_handler = MagicMock(side_effect=AssertionError('forbidden tool executed'))
    registry.register(name='mcp__other__cockpit_create', toolset='mcp-other',
        schema={'name': 'mcp__other__cockpit_create', 'description': 'Unrelated mutation',
                'parameters': {'type': 'object', 'properties': {}}}, handler=forbidden_handler)
    agent = SimpleNamespace(platform='webhook', quiet_mode=True, enabled_toolsets=['cockpit-followup'],
        context_compressor=MagicMock())
    _load_tools(agent, agent.enabled_toolsets, None)
    _inject_context_engine_tools(agent)
    visible = {tool['function']['name'] for tool in agent.tools}
    assert visible == {'tool_search', 'tool_describe', 'tool_call'}, visible
    from model_tools import _dispatch_bridge_tool, get_tool_definitions
    raw = get_tool_definitions(enabled_toolsets=agent.enabled_toolsets,
        disabled_toolsets=agent.disabled_toolsets, quiet_mode=True, skip_tool_search_assembly=True)
    assert {tool['function']['name'] for tool in raw} == expected, raw
    def bridge(name, arguments):
        return _dispatch_bridge_tool(name, arguments, agent.enabled_toolsets, agent.disabled_toolsets)
    searched, target = bridge('tool_search', {'queries': ['cockpit'], 'limit': 50})
    assert target is None and set(json.loads(searched)['tools']) == expected, searched
    for name in expected:
        arguments = {'approvalId': 'mini:11111111-1111-4111-8111-111111111111'} if name.endswith('approval_status') else {'chat': 'mini:ck-fixture', 'chatCreatedAt': 123}
        error, target = bridge('tool_call', {'calls': [{'name': name, 'arguments': arguments}]})
        assert error is None and target == (name, arguments), (error, target)
    forbidden = ['terminal', 'read_file', 'manage_connections', 'mcp__other__cockpit_create',
        'mcp__cockpit_followup__cockpit_create', 'mcp__cockpit_followup__cockpit_say',
        'mcp__cockpit_followup__cockpit_events', 'connectors__mail__send']
    described, _ = bridge('tool_describe', {'names': sorted(expected)})
    assert set(json.loads(described)['tools']) == expected, described
    for name in forbidden:
        described, _ = bridge('tool_describe', {'names': [name]})
        assert json.loads(described)['tools'] == {}, described
        error, target = bridge('tool_call', {'calls': [{'name': name, 'arguments': {}}]})
        assert error and target is None, (name, error, target)
    forbidden_handler.assert_not_called()
    assert not memory_provider_tools_enabled(agent.enabled_toolsets, agent.disabled_toolsets)
    agent.context_compressor.get_tool_schemas.assert_not_called()
    print('PASS: model-visible search/describe/call bridge grants exactly ' + ', '.join(sorted(expected)) + '; all other calls denied')


async def check_text_delivery(adapter, event):
    import builtins
    import io
    from gateway.config import PlatformConfig
    from gateway.platforms.base import BasePlatformAdapter
    from plugins.platforms.telegram.adapter import TelegramAdapter

    telegram = TelegramAdapter(PlatformConfig(enabled=True, token='offline-fixture', extra={}))
    telegram._bot, telegram._app = AsyncMock(), MagicMock()
    telegram._bot.send_message.return_value = SimpleNamespace(message_id=1)
    runner = adapter.gateway_runner or adapter._message_handler.__self__
    adapter.gateway_runner = runner
    assert adapter._final_delivery_adapter(event.source) is adapter
    with patch.object(runner, '_delivery_adapter_for', return_value=telegram):
        assert adapter._final_delivery_adapter(event.source) is adapter
    for method in ('send_document', 'send_video', 'send_voice', 'send_image_file'):
        assert getattr(type(adapter), method) is getattr(BasePlatformAdapter, method)
    with tempfile.TemporaryDirectory(prefix='cockpit-media-contract-') as directory:
        target = Path(directory) / 'private-fixture.pdf'
        sentinel = 'PRIVATE-FIXTURE-MUST-NOT-BE-READ'
        target.write_text(sentinel)
        resolved_target = target.resolve()
        opened = []
        def guarded_open(original):
            def open_file(file, *args, **kwargs):
                if isinstance(file, (str, os.PathLike)) and Path(file).resolve() == resolved_target:
                    opened.append(str(file))
                    raise AssertionError('attachment content was opened')
                return original(file, *args, **kwargs)
            return open_file
        with patch.object(runner, '_authorization_adapter', return_value=telegram), \
                patch('gateway.mirror.mirror_to_session') as mirror, \
                patch('builtins.open', side_effect=guarded_open(builtins.open)), \
                patch('io.open', side_effect=guarded_open(io.open)):
            # Even directives arriving at Telegram.send itself remain text, never uploads.
            result = await adapter.send(event.source.chat_id, 'Literal MEDIA:' + str(target))
            assert result.success, result
            extracted = await adapter._extract_response_content(
                'Progress.\nMEDIA:' + str(target), event, 'offline-contract', is_ephemeral_response=False)
            assert extracted.media_files, extracted
            assert (await adapter.send(event.source.chat_id, extracted.text_content)).success
            await adapter._deliver_attachments(event, extracted, {}, anything_sent=True, record_delivery=lambda _: None)
            bare = await adapter._extract_response_content(str(target), event, 'offline-contract', is_ephemeral_response=False)
            assert bare.local_files, bare
            await adapter._deliver_attachments(event, bare, {}, anything_sent=False, record_delivery=lambda _: None)
            for method, argument in [('send_document', 'file_path'), ('send_video', 'video_path'),
                                     ('send_voice', 'audio_path'), ('send_image_file', 'image_path')]:
                await getattr(adapter, method)(chat_id=event.source.chat_id, **{argument: str(target)})
            mirror.assert_not_called()
        assert telegram._bot.send_message.await_count >= 2
        assert not opened, opened
        assert all(call[0] in ('send_message', '__bool__') for call in telegram._bot.mock_calls), telegram._bot.mock_calls
        assert sentinel not in str(telegram._bot.mock_calls)
    print('PASS: real webhook-to-Telegram text path and MEDIA attachment fallbacks never read/upload files or mirror user turns')


async def check():
    from aiohttp import web
    from aiohttp.test_utils import TestClient, TestServer
    from gateway.config import PlatformConfig
    from gateway.platforms.webhook import WebhookAdapter
    from hermes_cli.tools_config import _get_platform_tools
    from tests.gateway.fixtures.webhook_route_authority import mount_authority

    config = json.loads(Path(__file__).with_name('hermes-config-fragment.json').read_text())
    assert _get_platform_tools(config, 'webhook') == set()
    config['platform_toolsets']['webhook'] = ['cockpit-followup']
    assert _get_platform_tools(config, 'webhook') == {'cockpit-followup'}
    assert config['mcp_servers']['cockpit-followup']['tools']['include'] == [
        'cockpit_approval_status', 'cockpit_status', 'cockpit_read']
    extra = config['platforms']['webhook']['extra']
    route = extra['routes']['cockpit-followup']
    assert route['mirror_to_session'] is False
    assert extra['host'] == '127.0.0.1'
    assert route['deliver_extra'] == {'chat_id': '8581406139'}
    assert not any(route.get(k) for k in ('cron_job', 'deliver_only', 'coalesce'))
    key = b'x' * 32
    route['secret'] = 'whsec_' + base64.b64encode(key).decode()
    adapter = WebhookAdapter(PlatformConfig(enabled=True, extra=extra))
    adapter.handle_message = AsyncMock()
    app = web.Application()
    mount_authority(app, adapter)
    app.router.add_post('/webhooks/{route_name}', adapter._handle_webhook)
    box = Outbox(Path(os.environ['HERMES_HOME']) / 'wake')
    box.stage({'events': [{'type': 'approval.decided', 'host': 'mini', 'chat': 'ck-fixture', 'chatCreatedAt': 123,
                          'data': {'id': '11111111-1111-4111-8111-111111111111', 'decision': 'approved'}}]})
    event_id, body = box.db.execute('SELECT id,body FROM wakes').fetchone()
    box.close()
    timestamp = int(time.time())
    headers = signed_headers(body, event_id, timestamp, key)
    async with TestClient(TestServer(app)) as client:
        async def send(data=body, signed=headers):
            response = await client.post('/webhooks/cockpit-followup', data=data, headers=signed)
            return response.status, await response.json()
        assert (await send(body + b' '))[0] == 401
        assert (await send(signed={**headers, 'webhook-id': 'forged'}))[0] == 401
        assert (await send(signed=signed_headers(body, event_id, timestamp - 301, key)))[0] == 401
        status, receipt = await send()
        assert status == 202 and receipt['status'] == 'accepted', (status, receipt)
        assert receipt['delivery_id'] == 'mcp-event:' + event_id
        event = adapter.handle_message.await_args.args[0]
        assert adapter.toolsets_for_source(event.source) == ['cockpit-followup']
        assert 'mini:11111111-1111-4111-8111-111111111111' in event.text
        assert 'chat hint: mini:ck-fixture; instance hint: 123;' in event.text
        assert 'pendingPrompt' in event.text and 'not a new work request' in event.text
        # The signed body eventId wins even over unsigned higher-priority delivery headers.
        status, receipt = await send(signed={**headers, 'X-GitHub-Delivery': 'forged-delivery'})
        assert status == 200 and receipt['status'] == 'duplicate', (status, receipt)
        adapter._seen_deliveries.clear()
        status, receipt = await send()
        assert status == 200 and receipt['status'] == 'duplicate', (status, receipt)
        adapter.handle_message.assert_awaited_once()
        await check_text_delivery(adapter, event)
    check_tool_surface(config)
    print('PASS: real Hermes signature, stale/tampered rejection, signed event identity, durable duplicate admission, read-only route toolsets; no inference or Telegram send')


if __name__ == '__main__':
    if len(sys.argv) not in (2, 3):
        raise SystemExit('usage: verify_hermes_contract.py /absolute/hermes-agent [cockpit-tool-schemas.json]')
    sys.path.insert(0, str(Path(sys.argv[1]).resolve(strict=True)))
    with tempfile.TemporaryDirectory(prefix='cockpit-wake-contract-') as temporary:
        os.environ['HERMES_DISABLE_LAZY_INSTALLS'] = '1'
        os.environ['HERMES_HOME'] = temporary
        os.environ['HERMES_TEST_ISOLATION'] = temporary
        os.environ['PYTEST_CURRENT_TEST'] = 'cockpit_wake_contract'
        sys.pycache_prefix = str(Path(temporary) / 'pycache')
        asyncio.run(check())
