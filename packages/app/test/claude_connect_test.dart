// "Connect Claude" in a hosted company's setup: the link comes from hq, the code goes to /login/code, and the row turns
// connected once hq says so. The app keeps nothing of the code.
import 'dart:convert';
import 'package:agent_company/data/auth_client.dart';
import 'package:agent_company/data/product_client.dart';
import 'package:agent_company/ui/onboarding/claude_connect.dart' show codeOf;
import 'package:agent_company/ui/onboarding/setup.dart';
import 'package:flutter/material.dart';
import 'package:flutter/services.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:http/http.dart' as http;
import 'package:http/testing.dart';
import 'product_test.dart' show productApp;

const hostedInitial = {'pending': true, 'consent': true, 'hosted': true, 'version': 'hosted-2026-11-28', 'manager': 'yoav', 'selected': <String>[]};

void main() {
  testWidgets('hosted setup: the consent is the hosted text, with no GitHub line and no "your server"', (tester) async {
    final client = ProductClient(const Session('https://acme.hive.example/hq', 'device'), httpClient: MockClient((r) async => http.Response('{}', 200)));
    addTearDown(client.close);
    await productApp(tester, home: SetupScreen(client: client, initial: {...hostedInitial, 'consent': false}, onDone: () {}));
    expect(find.text("Workers act inside your company's own space on Hive Code's server, with your Claude account."), findsOneWidget);
    expect(find.text("Run commands and read, change or delete files in your company's space"), findsOneWidget);
    expect(find.textContaining('GitHub'), findsNothing);
    expect(find.textContaining('your server'), findsNothing);
  });

  for (final language in ['en', 'he']) {
    testWidgets('hosted setup: Connect Claude opens the sign-in, the code goes to its endpoint, then Claude is connected ($language)', (tester) async {
      var connected = false;
      final calls = <String>[];
      final bodies = <String, Object?>{};
      final client = ProductClient(const Session('https://acme.hive.example/hq', 'device'), httpClient: MockClient((r) async {
        final path = r.url.path.replaceFirst('/hq', '');
        calls.add('${r.method} $path');
        if (r.body.isNotEmpty) bodies[path] = jsonDecode(r.body);
        Object value = {};
        if (path == '/api/setup/check') {
          value = jsonDecode(r.body)['service'] == 'claude'
              ? {'service': 'claude', 'connected': connected, 'account': 'claude', 'managed': true}
              : {'service': 'github', 'connected': true};
        }
        if (path == '/api/accounts/claude/login') value = {'askId': 'account-login-claude-1', 'url': 'https://claude.com/cai/oauth/authorize?code=true'};
        if (path == '/api/accounts/claude/login/code') { connected = true; value = {'accepted': true}; }
        if (path == '/api/accounts') value = {'accounts': [{'name': 'claude', 'login_pending': false}]};
        return http.Response(jsonEncode(value), 200);
      }));
      addTearDown(client.close);
      await productApp(tester, language: language, home: SetupScreen(client: client, initial: hostedInitial, onDone: () {}));
      // The consent came from the website: the app opens at "Almost ready", with the button instead of a terminal hint.
      expect(find.byKey(const Key('claude-connect')), findsOneWidget);
      expect(find.textContaining('claude auth login'), findsNothing);
      // The link is asked for as the step shows, so the tap opens Claude's page at once (no wait for the browser to block).
      expect(calls, contains('POST /api/accounts/claude/login'));
      final before = calls.length;

      await tester.tap(find.byKey(const Key('claude-connect')));
      await tester.pumpAndSettle();
      expect(calls.length, before, reason: 'the tap itself asks nothing');
      expect(find.byKey(const Key('claude-paste')), findsOneWidget);
      expect(find.byKey(const Key('claude-open')), findsOneWidget);
      await tester.enterText(find.byKey(const Key('claude-code')), 'the-code-from-claude');
      await tester.tap(find.byKey(const Key('claude-submit')));
      await tester.pump();
      await tester.pump(const Duration(seconds: 2));
      await tester.pumpAndSettle();

      expect(bodies['/api/accounts/claude/login/code'], {'code': 'the-code-from-claude'});
      expect(calls.where((c) => c.contains('/api/asks/')), isEmpty, reason: 'never through the asks');
      expect(find.byKey(const Key('claude-connect')), findsNothing);
      expect(find.byKey(const Key('claude-code')), findsNothing);
    });
  }

  test('codeOf: only a code of this sign-in, the way Claude\'s page shows it', () {
    const url = 'https://claude.com/cai/oauth/authorize?code=true&client_id=x&state=St4te-of-this_1';
    expect(codeOf('  aBc123-_xyz789#St4te-of-this_1 \n', url), 'aBc123-_xyz789#St4te-of-this_1');
    expect(codeOf('aBc123-_xyz789#another-state-2', url), isNull, reason: 'another sign-in');
    expect(codeOf('aBc123-_xyz789', url), isNull);
    expect(codeOf('my password 123', url), isNull);
    expect(codeOf('https://evil.example/#St4te-of-this_1', url), isNull);
    expect(codeOf('', url), isNull);
    expect(codeOf(null, url), isNull);
  });

  group('hosted setup: the code comes back from the clipboard, never typed', () {
    const state = 'St4te-of-this_1';
    const theCode = 'aBc123-_xyz789#$state';
    late String? clip;
    late List<String> calls;
    late Map<String, Object?> bodies;
    late bool connected;

    Future<ProductClient> setUp(WidgetTester tester) async {
      clip = null; calls = []; bodies = {}; connected = false;
      tester.binding.defaultBinaryMessenger.setMockMethodCallHandler(SystemChannels.platform, (call) async {
        if (call.method == 'Clipboard.getData') return clip == null ? null : {'text': clip};
        return null;
      });
      addTearDown(() => tester.binding.defaultBinaryMessenger.setMockMethodCallHandler(SystemChannels.platform, null));
      final client = ProductClient(const Session('https://acme.hive.example/hq', 'device'), httpClient: MockClient((r) async {
        final path = r.url.path.replaceFirst('/hq', '');
        calls.add('${r.method} $path');
        if (r.body.isNotEmpty) bodies[path] = jsonDecode(r.body);
        Object value = {};
        if (path == '/api/setup/check') value = {'service': 'claude', 'connected': connected, 'account': 'claude', 'managed': true};
        if (path == '/api/accounts/claude/login') value = {'askId': 'account-login-claude-1', 'url': 'https://claude.com/cai/oauth/authorize?code=true&state=$state'};
        if (path == '/api/accounts/claude/login/code') { connected = true; value = {'accepted': true}; }
        if (path == '/api/accounts') value = {'accounts': [{'name': 'claude', 'login_pending': false}]};
        return http.Response(jsonEncode(value), 200);
      }));
      addTearDown(client.close);
      await productApp(tester, home: SetupScreen(client: client, initial: hostedInitial, onDone: () {}));
      await tester.tap(find.byKey(const Key('claude-connect')));
      await tester.pumpAndSettle();
      return client;
    }

    Future<void> comeBack(WidgetTester tester) async {
      tester.binding.handleAppLifecycleStateChanged(AppLifecycleState.inactive);
      tester.binding.handleAppLifecycleStateChanged(AppLifecycleState.resumed);
      await tester.pump();
      await tester.pump(const Duration(seconds: 2));
      await tester.pumpAndSettle();
    }

    testWidgets('back from Claude\'s page with its code copied: connected, with no paste and no button', (tester) async {
      await setUp(tester);
      clip = theCode;
      await comeBack(tester);
      expect(bodies['/api/accounts/claude/login/code'], {'code': theCode});
      expect(find.byKey(const Key('claude-paste')), findsNothing, reason: 'Claude is connected');
    });

    testWidgets('anything else on the clipboard is never sent; the button says there is no code yet', (tester) async {
      await setUp(tester);
      for (final other in ['my password 123', 'aBc123-_xyz789#another-state-2']) {
        clip = other;
        await comeBack(tester);
        await tester.tap(find.byKey(const Key('claude-paste')));
        await tester.pumpAndSettle();
      }
      expect(calls.where((c) => c.endsWith('/login/code')), isEmpty);
      expect(find.text("No code from Claude has been copied yet. Copy it on Claude's page and come back here."), findsOneWidget);
      // Then the code: one tap of the button sends it (a browser that reads the clipboard only from a tap).
      clip = theCode;
      await tester.tap(find.byKey(const Key('claude-paste')));
      await tester.pump();
      await tester.pump(const Duration(seconds: 2));
      await tester.pumpAndSettle();
      expect(bodies['/api/accounts/claude/login/code'], {'code': theCode});
    });

    testWidgets('a whole code pasted into the field goes at once', (tester) async {
      await setUp(tester);
      await tester.enterText(find.byKey(const Key('claude-code')), theCode);
      await tester.pump();
      await tester.pump(const Duration(seconds: 2));
      await tester.pumpAndSettle();
      expect(bodies['/api/accounts/claude/login/code'], {'code': theCode});
      expect(calls.where((c) => c.endsWith('/login/code')).length, 1);
    });
  });
}
