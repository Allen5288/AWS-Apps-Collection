'use strict';

// Day 4: operations. These are string assertions on template.yaml
// (plus a real JSON.parse of the dashboard body), following the
// pattern of template.test.js — there is no AWS account here, so
// what is proven is that the alarms, filters and dashboard are wired
// to the right metrics, dimensions and thresholds, not that AWS has
// accepted them. That last part needs a real deploy.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const root = path.join(__dirname, '..');
const template = fs.readFileSync(path.join(root, 'template.yaml'), 'utf8');
const deploy = fs.readFileSync(path.join(root, 'deploy.sh'), 'utf8');
const readme = fs.readFileSync(path.join(root, 'README.md'), 'utf8');

/** Slice out one resource block (from its name to the next resource). */
function resourceBlock(name) {
  const start = template.indexOf(`\n  ${name}:\n`);
  assert.notEqual(start, -1, `resource ${name} exists`);
  const rest = template.slice(start + 1);
  const next = rest.slice(name.length + 4).search(/\n  [A-Za-z][A-Za-z0-9]*:\n/);
  return next === -1 ? rest : rest.slice(0, name.length + 4 + next);
}

test('eight alarms cover 5xx, throttles, auth, consumer and queues', () => {
  assert.equal((template.match(/Type: AWS::CloudWatch::Alarm/g) || []).length, 8);
  for (const name of [
    'Api5xxAlarm',
    'ApiThrottledAlarm',
    'AuthFailureAlarm',
    'CreateOrderThrottleAlarm',
    'KitchenNotifyThrottleAlarm',
    'KitchenNotifyErrorsAlarm',
    'KitchenQueueAgeAlarm',
    'DlqDepthAlarm',
  ]) {
    assert.match(resourceBlock(name), /Type: AWS::CloudWatch::Alarm/);
  }
});

test('DLQ alarm fires on the first dead-lettered notification', () => {
  const alarm = resourceBlock('DlqDepthAlarm');
  assert.match(alarm, /Namespace: AWS\/SQS/);
  assert.match(alarm, /MetricName: ApproximateNumberOfMessagesVisible/);
  assert.match(alarm, /Value: !GetAtt KitchenDeadLetterQueue\.QueueName/);
  assert.match(alarm, /Threshold: 1/);
  assert.match(alarm, /Period: 60/);
});

test('5xx alarm uses the native API Gateway metric for this stage', () => {
  const alarm = resourceBlock('Api5xxAlarm');
  assert.match(alarm, /Namespace: AWS\/ApiGateway/);
  assert.match(alarm, /MetricName: 5xx/);
  assert.match(alarm, /Value: !Ref OrdersApi/);
  assert.match(alarm, /Value: !Ref StageName/);
  assert.match(alarm, /Threshold: 3/);
  assert.match(alarm, /Period: 300/);
});

test('throttle alarms watch 429s and both Lambda functions', () => {
  const api = resourceBlock('ApiThrottledAlarm');
  assert.match(api, /MetricName: ThrottledRequests/);
  assert.match(api, /Threshold: 10/);
  for (const [alarmName, fn] of [
    ['CreateOrderThrottleAlarm', 'CreateOrderFunction'],
    ['KitchenNotifyThrottleAlarm', 'KitchenNotifyFunction'],
  ]) {
    const alarm = resourceBlock(alarmName);
    assert.match(alarm, /Namespace: AWS\/Lambda/);
    assert.match(alarm, /MetricName: Throttles/);
    assert.match(alarm, new RegExp(`Value: !Ref ${fn}`));
    assert.match(alarm, /Threshold: 1/);
  }
});

test('queue-age and consumer-error alarms guard the kitchen path', () => {
  const age = resourceBlock('KitchenQueueAgeAlarm');
  assert.match(age, /MetricName: ApproximateAgeOfOldestMessage/);
  assert.match(age, /Value: !GetAtt KitchenQueue\.QueueName/);
  assert.match(age, /Threshold: 300/);
  assert.match(age, /EvaluationPeriods: 2/);
  const errors = resourceBlock('KitchenNotifyErrorsAlarm');
  assert.match(errors, /MetricName: Errors/);
  assert.match(errors, /Value: !Ref KitchenNotifyFunction/);
  assert.match(errors, /Threshold: 3/);
});

test('every alarm ignores missing data and notifies the one topic', () => {
  // A closed shop emits no metrics; missing data must not alarm.
  assert.equal((template.match(/TreatMissingData: notBreaching/g) || []).length, 8);
  assert.equal(
    (template.match(/AlarmActions: \[!Ref AlarmNotificationTopic\]/g) || []).length,
    8
  );
  assert.equal(
    (template.match(/OKActions: \[!Ref AlarmNotificationTopic\]/g) || []).length,
    8
  );
});

test('log metric filters count 5xx, 401, 409 and 429 from access logs', () => {
  assert.equal((template.match(/Type: AWS::Logs::MetricFilter/g) || []).length, 4);
  for (const [filter, pattern, metric] of [
    ['Api5xxLogFilter', '{ $.status >= 500 }', 'Api5xxFromLogs'],
    ['AuthFailureLogFilter', '{ $.status = 401 }', 'AuthFailures'],
    ['OrderConflictLogFilter', '{ $.status = 409 }', 'OrderConflicts'],
    ['ThrottledLogFilter', '{ $.status = 429 }', 'ThrottledRequests'],
  ]) {
    const block = resourceBlock(filter);
    assert.ok(block.includes(`FilterPattern: '${pattern}'`), `${filter} pattern`);
    assert.ok(block.includes(`MetricName: ${metric}`), `${filter} metric`);
    assert.match(block, /LogGroupName: !Ref ApiAccessLogGroup/);
    assert.match(block, /DefaultValue: 0/);
  }
  // Filters compare status numerically, so the access-log format
  // must emit it as a JSON number, not a quoted string.
  assert.match(template, /"status":\$context\.status/);
  assert.doesNotMatch(template, /"status":"\$context\.status"/);
  // Per-stack namespace: dev and prod counts never mix.
  assert.match(template, /MetricNamespace: !Sub 'OrderWebhookApi\/\$\{AWS::StackName\}'/);
});

test('auth-failure alarm reads the log-filter metric', () => {
  const alarm = resourceBlock('AuthFailureAlarm');
  assert.match(alarm, /MetricName: AuthFailures/);
  assert.match(alarm, /Namespace: !Sub 'OrderWebhookApi\/\$\{AWS::StackName\}'/);
  assert.match(alarm, /Threshold: 10/);
});

test('alarm email is optional and the subscription is conditional', () => {
  assert.match(template, /AlarmEmail:/);
  assert.match(template, /Default: ''/);
  assert.match(template, /HasAlarmEmail: !Not \[!Equals \[!Ref AlarmEmail, ''\]\]/);
  const subscription = resourceBlock('AlarmEmailSubscription');
  assert.match(subscription, /Condition: HasAlarmEmail/);
  assert.match(subscription, /Protocol: email/);
  assert.match(subscription, /Endpoint: !Ref AlarmEmail/);
  // deploy.sh only passes the parameter when ALARM_EMAIL is set.
  assert.match(deploy, /ALARM_EMAIL/);
  assert.match(deploy, /PARAMETER_OVERRIDES\+=\("AlarmEmail=\$ALARM_EMAIL"\)/);
});

test('dashboard body is valid JSON with alarm and metric widgets', () => {
  const start = template.indexOf('DashboardBody: !Sub |\n');
  assert.notEqual(start, -1);
  const body = template
    .slice(start + 'DashboardBody: !Sub |\n'.length)
    .split('\n\n  OrdersTable:')[0]
    .split('\n')
    .map((line) => line.replace(/^ {8}/, ''))
    .join('\n')
    .replace(/\$\{[^}]+\}/g, 'placeholder');
  const dashboard = JSON.parse(body);
  assert.ok(dashboard.widgets.length >= 8);
  const alarmWidget = dashboard.widgets.find((w) => w.type === 'alarm');
  assert.equal(alarmWidget.properties.alarms.length, 8);
  const metricText = JSON.stringify(dashboard.widgets.filter((w) => w.type === 'metric'));
  for (const metric of [
    'AWS/ApiGateway',
    'AWS/Lambda',
    'AWS/SQS',
    'ApproximateAgeOfOldestMessage',
    'AuthFailures',
    'OrderConflicts',
    'ThrottledRequests',
  ]) {
    assert.ok(metricText.includes(metric), `dashboard shows ${metric}`);
  }
  assert.match(template, /DashboardName: !Sub '\$\{AWS::StackName\}-orders'/);
  assert.match(template, /OperationsDashboardName:/);
  assert.match(template, /AlarmNotificationTopicArn:/);
});

test('README carries the runbook and sender retry rules', () => {
  assert.match(readme, /## Operations \(Day 4\)/);
  for (const alarm of [
    'Api5xxAlarm',
    'DlqDepthAlarm',
    'KitchenQueueAgeAlarm',
    'ApiThrottledAlarm',
    'AuthFailureAlarm',
  ]) {
    assert.ok(readme.includes(alarm), `runbook covers ${alarm}`);
  }
  assert.match(readme, /## For senders: retry and backoff/);
  assert.match(readme, /same `orderId` and the same payload/);
  assert.match(readme, /Do not retry/);
});
