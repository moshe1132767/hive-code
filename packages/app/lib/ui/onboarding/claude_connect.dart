// "Connect Claude" in setup's "Almost ready" step: the sign-in of a managed account (a hosted company has no terminal).
// hq runs Anthropic's own `claude auth login` for the account (POST /api/accounts/<name>/login answers the link), he
// signs in on Claude's page, and the code Claude shows him goes to POST /api/accounts/<name>/login/code, which writes it
// to that same process and stores it nowhere (accounts.ts submitCode). Nothing here keeps it either. The binary is Claude
// Code as published, and the sign-in completes through Anthropic's own flow.
import 'dart:async';
import 'package:flutter/material.dart';
import '../../data/product_client.dart';
import '../../l10n/app_localizations.dart';
import '../../native/open_url.dart';
import '../../theme/tokens.dart';

class ClaudeConnect extends StatefulWidget {
  const ClaudeConnect({super.key, required this.client, required this.account, required this.onConnected});
  final ProductClient client;
  /// The managed account to sign in (POST /api/setup/check says which).
  final String account;
  final VoidCallback onConnected;
  @override
  State<ClaudeConnect> createState() => _ClaudeConnectState();
}

enum _Problem { none, start, retry, timeout }

class _ClaudeConnectState extends State<ClaudeConnect> {
  final code = TextEditingController();
  String? askId, url;
  bool busy = false, checking = false;
  _Problem problem = _Problem.none;

  @override
  void dispose() { code.dispose(); super.dispose(); }

  String get _base => '/api/accounts/${Uri.encodeComponent(widget.account)}';

  /// A new sign-in, or the one already waiting (hq keeps one per account).
  Future<void> start({bool open = true}) async {
    if (busy) return;
    setState(() { busy = true; problem = _Problem.none; });
    try {
      final v = await widget.client.request('$_base/login', {});
      if (!mounted) return;
      setState(() { askId = v['askId'] as String?; url = v['url'] as String?; code.clear(); });
      // A browser that blocks the new tab still has the button below to open it.
      if (open && url != null) unawaited(openExternalUrl(url!).catchError((_) => false));
    } catch (_) {
      if (mounted) setState(() => problem = _Problem.start);
    } finally {
      if (mounted) setState(() => busy = false);
    }
  }

  Future<void> submit() async {
    final c = code.text.trim();
    if (c.isEmpty || askId == null || busy) return;
    setState(() { busy = true; checking = true; problem = _Problem.none; });
    final sent = askId;
    try {
      await widget.client.request('$_base/login/code', {'code': c});
      code.clear();
      // hq gives the code to the waiting `claude auth login`, then checks who signed in: up to about a minute.
      for (var i = 0; i < 50 && mounted; i++) {
        await Future<void>.delayed(const Duration(milliseconds: 1500));
        final s = await widget.client.request('/api/setup/check', {'service': 'claude'});
        if (s['connected'] == true) { widget.onConnected(); return; }
        // Not taken, or another account than this company's: hq has already opened a new sign-in for it.
        final accounts = (await widget.client.request('/api/accounts'))['accounts'] as List? ?? const [];
        final row = accounts.cast<Map>().where((a) => a['name'] == widget.account).firstOrNull;
        if (row?['login_pending'] == true) {
          final v = await widget.client.request('$_base/login', {});
          if (v['askId'] != sent) {
            if (mounted) setState(() { askId = v['askId'] as String?; url = v['url'] as String?; code.clear(); problem = _Problem.retry; });
            return;
          }
        }
      }
      if (mounted) setState(() { askId = null; url = null; problem = _Problem.timeout; });
    } catch (_) {
      if (mounted) setState(() { askId = null; url = null; problem = _Problem.start; });
    } finally {
      if (mounted) setState(() { busy = false; checking = false; });
    }
  }

  @override
  Widget build(BuildContext context) {
    final l = AppLocalizations.of(context), p = context.p;
    final error = switch (problem) {
      _Problem.start => l.claudeConnectError,
      _Problem.retry => l.claudeConnectRetry,
      _Problem.timeout => l.claudeConnectTimeout,
      _Problem.none => null,
    };
    return Padding(
      padding: const EdgeInsets.only(bottom: 8),
      child: Column(crossAxisAlignment: CrossAxisAlignment.stretch, children: [
        if (url == null) ...[
          Text(l.claudeConnectHint, style: T.body.copyWith(color: p.text2)),
          const SizedBox(height: 12),
          FilledButton(key: const Key('claude-connect'), onPressed: busy ? null : () => start(),
            child: Text(problem == _Problem.none ? l.claudeConnect : l.claudeConnectAgain)),
        ] else ...[
          Text(l.claudeConnectStep1, style: T.body.copyWith(color: p.text)),
          const SizedBox(height: 8),
          OutlinedButton(key: const Key('claude-open'), onPressed: () => openExternalUrl(url!), child: Text(l.claudeConnectOpen)),
          const SizedBox(height: 16),
          Text(l.claudeConnectStep2, style: T.body.copyWith(color: p.text)),
          const SizedBox(height: 8),
          TextField(
            key: const Key('claude-code'),
            controller: code,
            enabled: !busy,
            textDirection: TextDirection.ltr,
            autocorrect: false,
            enableSuggestions: false,
            onSubmitted: (_) => submit(),
            decoration: InputDecoration(labelText: l.claudeConnectCode),
          ),
          const SizedBox(height: 8),
          FilledButton(key: const Key('claude-submit'), onPressed: busy ? null : submit,
            child: Text(checking ? l.claudeConnectWorking : l.claudeConnectSubmit)),
        ],
        if (error != null)
          Semantics(liveRegion: true, child: Padding(padding: const EdgeInsets.only(top: 12), child: Text(error, style: T.body.copyWith(color: p.text)))),
      ]),
    );
  }
}
