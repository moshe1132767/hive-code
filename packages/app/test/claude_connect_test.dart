// "Connect Claude" in a hosted company's setup: the link comes from hq, the code goes to /login/code, and the row turns
// connected once hq says so. The app keeps nothing of the code.
import 'dart:convert';
import 'package:agent_company/data/auth_client.dart';
import 'package:agent_company/data/product_client.dart';
import 'package:agent_company/ui/onboarding/setup.dart';
import 'package:flutter/material.dart';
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

      await tester.tap(find.byKey(const Key('claude-connect')));
      await tester.pumpAndSettle();
      expect(calls, contains('POST /api/accounts/claude/login'));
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
}
