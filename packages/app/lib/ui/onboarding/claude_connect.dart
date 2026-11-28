// "Connect Claude" in setup's "Almost ready" step: the sign-in of a managed account (a hosted company has no terminal).
// hq runs Anthropic's own `claude auth login` for the account (POST /api/accounts/<name>/login answers the link), he
// signs in on Claude's page, and the code Claude shows him goes to POST /api/accounts/<name>/login/code, which writes it
// to that same process and stores it nowhere (accounts.ts submitCode). Nothing here keeps it either. The binary is Claude
// Code as published, and the sign-in completes through Anthropic's own flow.
//
// Nothing to type: the link is asked for as soon as the step shows, so "Connect Claude" opens Claude's page in the tap
// itself (a browser blocks a tab that opens after a wait). Claude's page ends on its code, with its own copy button. When
// he comes back to the app, the code he copied is read from the clipboard and sent. Only a code of this very sign-in is
// taken, `<code>#<state>` with the state of hq's link (codeOf); anything else on the clipboard stays there and goes
// nowhere. A browser that lets a page read the clipboard only from a tap (Safari) gets one tap, "Paste the code", and
// the field stays for pasting by hand.
import 'dart:async';
import 'package:flutter/material.dart';
import 'package:flutter/services.dart';
import '../../data/product_client.dart';
import '../../l10n/app_localizations.dart';
import '../../native/open_url.dart';
import '../../theme/tokens.dart';

/// The code Claude's page shows, `<code>#<state>`, when it belongs to the sign-in at [url] (the same `state`); else null.
String? codeOf(String? text, String? url) {
  final t = (text ?? '').trim();
  if (t.isEmpty || t.length > 2000) return null;
  final m = RegExp(r'^[A-Za-z0-9._~-]{8,}#([A-Za-z0-9._~-]{8,})$').firstMatch(t);
  if (m == null) return null;
  final state = url == null ? null : Uri.tryParse(url)?.queryParameters['state'];
  return state == null || state.isEmpty || m.group(1) == state ? t : null;
}

class ClaudeConnect extends StatefulWidget {
  const ClaudeConnect({super.key, required this.client, required this.account, required this.onConnected});
  final ProductClient client;
  /// The managed account to sign in (POST /api/setup/check says which).
  final String account;
  final VoidCallback onConnected;
  @override
  State<ClaudeConnect> createState() => _ClaudeConnectState();
}

enum _Problem { none, start, retry, timeout, noCode }

class _ClaudeConnectState extends State<ClaudeConnect> with WidgetsBindingObserver {
  final code = TextEditingController();
  String? askId, url;
  /// Claude's page was opened: from here on, coming back to the app looks for its code on the clipboard.
  bool opened = false;
  /// "Connect Claude" was tapped before the link came: it opens as soon as it does.
  bool openWhenReady = false;
  bool busy = false, checking = false;
  /// The code last sent: coming back again with the same clipboard does not send it twice.
  String? sent;
  _Problem problem = _Problem.none;

  @override
  void initState() {
    super.initState();
    WidgetsBinding.instance.addObserver(this);
    unawaited(start(open: false));
  }

  @override
  void dispose() {
    WidgetsBinding.instance.removeObserver(this);
    code.dispose();
    super.dispose();
  }

  @override
  void didChangeAppLifecycleState(AppLifecycleState state) {
    // Back from Claude's page, with its code on the clipboard.
    if (state == AppLifecycleState.resumed && opened) unawaited(fromClipboard(byHand: false));
  }

  String get _base => '/api/accounts/${Uri.encodeComponent(widget.account)}';

  /// A new sign-in, or the one already waiting (hq keeps one per account). A sign-in hq is still starting (the hosting
  /// controller starts one when the company is handed over) answers in a moment: asked again a few times first.
  Future<void> start({bool open = true}) async {
    if (busy) { openWhenReady = openWhenReady || open; return; }
    setState(() { busy = true; problem = _Problem.none; });
    try {
      Map<String, dynamic>? v;
      for (var i = 0; v == null; i++) {
        try { v = await widget.client.request('$_base/login', {}); }
        catch (_) { if (i >= 3 || !mounted) rethrow; await Future<void>.delayed(const Duration(milliseconds: 1500)); }
      }
      if (!mounted) return;
      setState(() { askId = v!['askId'] as String?; url = v['url'] as String?; code.clear(); });
      // After a wait the browser may block the new tab: the step's own button opens it again.
      if ((open || openWhenReady) && url != null) openPage();
    } catch (_) {
      if (mounted) setState(() => problem = _Problem.start);
    } finally {
      openWhenReady = false;
      if (mounted) setState(() => busy = false);
    }
  }

  /// Claude's page in a new tab of the browser (on Android, the browser).
  void openPage() {
    if (url == null) return;
    unawaited(openExternalUrl(url!).catchError((_) => false));
    setState(() { opened = true; problem = _Problem.none; });
  }

  void connect() {
    if (url != null && askId != null) { openPage(); return; }
    openWhenReady = true;
    unawaited(start());
  }

  /// The code he copied on Claude's page. Coming back by itself says nothing when there is none; the button does.
  Future<void> fromClipboard({required bool byHand}) async {
    if (busy || askId == null) return;
    String? text;
    try { text = (await Clipboard.getData(Clipboard.kTextPlain))?.text; } catch (_) { text = null; }
    if (!mounted || busy) return;
    final c = codeOf(text, url);
    if (c == null || (!byHand && c == sent)) {
      if (byHand) setState(() => problem = _Problem.noCode);
      return;
    }
    code.text = c;
    await submit();
  }

  Future<void> submit() async {
    final c = code.text.trim();
    if (c.isEmpty || askId == null || busy) return;
    setState(() { busy = true; checking = true; problem = _Problem.none; sent = c; });
    final asked = askId;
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
          if (v['askId'] != asked) {
            if (mounted) setState(() { askId = v['askId'] as String?; url = v['url'] as String?; code.clear(); problem = _Problem.retry; });
            return;
          }
        }
      }
      if (mounted) setState(() { askId = null; url = null; opened = false; problem = _Problem.timeout; });
    } catch (_) {
      if (mounted) setState(() { askId = null; url = null; opened = false; problem = _Problem.start; });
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
      _Problem.noCode => l.claudeConnectNoCode,
      _Problem.none => null,
    };
    return Padding(
      padding: const EdgeInsets.only(bottom: 8),
      child: Column(crossAxisAlignment: CrossAxisAlignment.stretch, children: [
        if (!opened) ...[
          Text(l.claudeConnectHint, style: T.body.copyWith(color: p.text2)),
          const SizedBox(height: 12),
          FilledButton(key: const Key('claude-connect'), onPressed: checking ? null : connect,
            child: Text(problem == _Problem.none ? l.claudeConnect : l.claudeConnectAgain)),
        ] else ...[
          Text(checking ? l.claudeConnectWorking : l.claudeConnectBack, style: T.body.copyWith(color: p.text)),
          const SizedBox(height: 12),
          FilledButton(key: const Key('claude-paste'), onPressed: busy ? null : () => fromClipboard(byHand: true),
            child: Text(checking ? l.claudeConnectWorking : l.claudeConnectPaste)),
          const SizedBox(height: 8),
          TextField(
            key: const Key('claude-code'),
            controller: code,
            enabled: !busy,
            textDirection: TextDirection.ltr,
            autocorrect: false,
            enableSuggestions: false,
            // Pasted by hand: a whole code of this sign-in goes at once, with no button.
            onChanged: (v) { if (!busy && codeOf(v, url) != null) unawaited(submit()); },
            onSubmitted: (_) => submit(),
            decoration: InputDecoration(labelText: l.claudeConnectCode),
          ),
          const SizedBox(height: 4),
          Wrap(alignment: WrapAlignment.spaceBetween, children: [
            TextButton(key: const Key('claude-submit'), onPressed: busy ? null : submit, child: Text(l.claudeConnectSubmit)),
            TextButton(key: const Key('claude-open'), onPressed: busy || url == null ? null : openPage, child: Text(l.claudeConnectOpen)),
          ]),
        ],
        if (error != null)
          Semantics(liveRegion: true, child: Padding(padding: const EdgeInsets.only(top: 12), child: Text(error, style: T.body.copyWith(color: p.text)))),
      ]),
    );
  }
}
