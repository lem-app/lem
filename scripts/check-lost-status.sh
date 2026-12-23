#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-or-later
# Copyright (c) 2025 Lem
#
# No shell script loses the status a check stands on.
#
#   scripts/check-lost-status.sh
#
# Of every tracked shell script under scripts/, e2e/ and deploy/, and every
# `run:` of a workflow, it refuses:
#
# - early: under pipefail, a pipeline whose status is read and one of whose
#   readers may leave before its input ends (grep -q, -m, -l; head; awk with
#   an exit outside END; sed with q). The writer then dies of SIGPIPE, and the
#   pipeline is false whatever the reader found.
# - bare: a `! command` with another command behind it and nothing that reads
#   its status. `set -e` does not stop at one.
#
# A status is read by && and ||, by if, while and until, by a $? or a plain
# `return` behind it, by `set -e`, and by whoever called, for the last command of a function, a script
# or a string given to eval or `sh -c`. It is not where `|| true` follows, nor
# in $(...) and <(...), except in an assignment, which has its $(...)'s. A
# writer of the form `{ ... || true; }` is never false, however it ends.
# A file that sets no options is one that others source: it is held to pipefail
# and `set -e`, and a harness section to harness-test.sh's own.
# Exits 0, or 1 listing each.

set -euo pipefail
cd "$(git rev-parse --show-toplevel)"

mapfile -t files < <(git grep -lIE '' -- scripts e2e deploy .github/workflows |
  while IFS= read -r f; do
    case "$f" in
      *.sh | .github/workflows/*.yml) echo "$f" ;;
      *) if IFS= read -r line <"$f" && [[ "$line" =~ ^#!.*[/\ ](ba|da)?sh( |$) ]]; then echo "$f"; fi ;;
    esac
  done)
[ "${#files[@]}" -gt 0 ] || { echo "check-lost-status: no shell script found" >&2; exit 1; }

exec perl - "${files[@]}" <<'PERL'
use strict;
use warnings;

my $file;
my %said;
my $refused = 0;

my %INSTEAD = (
  grep => '`grep X >/dev/null` for `grep -q X`',
  awk => 'decide in END',
  head => '`sed -n 1p` for `head -1`',
  sed => '`sed -n 1p` for `head -1`',
);

sub refuse {
  my ($line, $why) = @_;
  return if $said{"$file:$line:$why"}++;
  $refused = 1;
  print STDERR "check-lost-status: $file:$line: $why\n";
}

sub refuse_early {
  my ($line, $reader) = @_;
  refuse($line, "$reader may leave before its input ends: the writer then dies of SIGPIPE, and pipefail makes the pipeline false whatever was found. Read it all: $INSTEAD{$reader}");
}

sub refuse_bare {
  my ($line, $command) = @_;
  refuse($line, "nothing reads this `!`, and `set -e` does not stop at one: write `if $command ...; then echo why; exit 1; fi`, or `&&` to what follows");
}

# --- The source, and the place in it that is read next.

our ($source, $at, $first_line, $counted_to, $counted_line);

sub at_end {
  return $at >= length $source;
}

sub next_character {
  $at++;
  return $at <= length $source ? substr $source, $at - 1, 1 : '';
}

my %anchored;

sub anchored {
  my $pattern = shift;
  return $anchored{$pattern} ||= qr/\G(?:$pattern)/;
}

# Whether PATTERN is what comes next.
sub comes {
  my $pattern = anchored(shift);
  pos($source) = $at;
  return $source =~ $pattern;
}

# Moves the place behind PATTERN, where that is what comes next.
sub take {
  my $pattern = anchored(shift);
  pos($source) = $at;
  return 0 unless $source =~ $pattern;
  $at = $+[0];
  return 1;
}

# The same, and returns what it matched, or nothing.
sub text_of {
  my $from = $at;
  take(shift);
  return substr $source, $from, $at - $from;
}

sub line_at {
  my $offset = shift;
  ($counted_to, $counted_line) = (0, $first_line) if $offset < $counted_to;
  $counted_line += substr($source, $counted_to, $offset - $counted_to) =~ tr/\n//;
  $counted_to = $offset;
  return $counted_line;
}

# --- What holds other text. Each begins behind its opening and moves the place
# behind its end. SUBSTITUTIONS, where one is given, gains each command
# substitution met: {kind, code, line}.

my $HERE_DOCUMENT = qr/\d*<<-?(?!<)[ \t]*\\?(['"]?)[^\s'"<>;|&()]+\1/;

sub here_document_body {
  my $here = shift;
  my $body = '';
  while (!at_end()) {
    my $row = text_of(qr/[^\n]*/);
    take(qr/\n/);
    $row =~ s/^\t+// if $here->{strips_tabs};
    last if $row eq $here->{tag};
    $body .= "$row\n";
  }
  return $body;
}

sub begin_here_document {
  my $operator = text_of($HERE_DOCUMENT) or return;
  my ($strips_tabs, $tag) = $operator =~ /<<(-?)[ \t]*(.*)/;
  my $quoted = $tag =~ s/^[\\'"]|['"]$//g;
  return {tag => $tag, strips_tabs => $strips_tabs, quoted => $quoted};
}

sub single_quoted {
  my $text = text_of(qr/[^']*/);
  take(qr/'/);
  return $text;
}

sub ansi_quoted {
  my $text = text_of(qr/(?:\\.|[^'\\])*/s);
  take(qr/'/);
  return $text;
}

sub double_quoted {
  my $substitutions = shift;
  my $text = '';
  while (!at_end()) {
    $text .= text_of(qr/[^"\\\$]+/);
    return $text if take(qr/"/);
    if (take(qr/\\(?=[\$"`\\])/)) {
      $text .= next_character();
    } elsif (comes(qr/\\/)) {
      $text .= text_of(qr/\\.?/s);
    } elsif (comes(qr/\$[({]/)) {
      my $from = $at;
      expansion($substitutions);
      $text .= substr $source, $from, $at - $from;
    } else {
      $text .= next_character();
    }
  }
  return $text;
}

# The code up to the ) that closes it.
sub parenthesised {
  my $from = $at;
  my $depth = 1;
  my $cases = 0;
  my @here_documents;
  while (!at_end()) {
    my $begins_word = $at == $from || substr($source, $at - 1, 1) =~ /[\s;(]/;
    if (take(qr/\\.?|[^\\'"#ce\d<\n()]+/s)) {
      next;
    } elsif (take(qr/'/)) {
      single_quoted();
    } elsif (take(qr/"/)) {
      double_quoted();
    } elsif ($begins_word && take(qr/#[^\n]*/)) {
      next;
    } elsif ($begins_word && take(qr/case\b/)) {
      $cases++;
    } elsif (take(qr/<<</)) {
      next;
    } elsif (my $here = begin_here_document()) {
      push @here_documents, $here;
    } elsif (take(qr/\n/)) {
      here_document_body($_) for splice @here_documents;
    } elsif ($cases && take(qr/esac\b/)) {
      $cases--;
    } elsif (take(qr/\(/)) {
      $depth++;
    } elsif (take(qr/\)/)) {
      next if $cases && $depth == 1;
      $depth--;
      return substr $source, $from, $at - 1 - $from if $depth == 0;
    } else {
      $at++;
    }
  }
  return substr $source, $from;
}

sub parameter {
  my $depth = 1;
  while (!at_end()) {
    if (take(qr/\\.?/s) || take(qr/'[^'}]*'/)) {
      next;
    } elsif (take(qr/"/)) {
      double_quoted();
    } elsif (take(qr/\$\(/)) {
      parenthesised();
    } elsif (take(qr/\{/)) {
      $depth++;
    } elsif (take(qr/\}/)) {
      $depth--;
      return if $depth == 0;
    } else {
      $at++;
    }
  }
}

# $((...)), $(...) or ${...}: what stands for it in its word.
sub expansion {
  my $substitutions = shift;
  if (take(qr/\$\((?=\()/)) {
    parenthesised();
    return '$(())';
  }
  my $line = $substitutions ? line_at($at) : 0;
  if (take(qr/\$\(/)) {
    my $code = parenthesised();
    push @$substitutions, {kind => 'command', code => $code, line => $line} if $substitutions;
    return '$()';
  }
  my $from = $at;
  take(qr/\$\{/);
  parameter();
  return substr $source, $from, $at - $from;
}

# --- Words and operators: {type, line}. A word also has {raw, text, quoted,
# substitutions}, where text is what is left without its quotes, and a
# redirection {takes_word, here_documents}.

sub is_assignment {
  my $text = shift;
  return $text =~ /^\w+(\[[^]]*\])?\+?=/;
}

sub array_or_pattern { # the ( of name=( or of an extended glob
  my ($text, $from, $substitutions) = @_;
  my $array = $text =~ /^\w+(\[[^]]*\])?\+?=$/;
  return 0 unless $array || ($at > $from && $text =~ /[?*+@!]$/);
  take(qr/\(/);
  my $line = line_at($at);
  my $elements = parenthesised();
  push @$substitutions, map { @{$_->{substitutions} || []} } tokens($elements, $line) if $array;
  return 1;
}

sub word {
  my $from = $at;
  my $text = '';
  my $quoted = 0;
  my @substitutions;
  while (!at_end()) {
    $text .= text_of(qr/[^\s;&|()<>\\\$'"?*+\@!=]+/);
    last if comes(qr/[\s;&|)]/);
    if (comes(qr/\(/)) {
      last unless array_or_pattern($text, $from, \@substitutions);
      $text .= '()';
    } elsif (comes(qr/[<>]\(/)) {
      my $line = line_at($at);
      take(qr/[<>]\(/);
      push @substitutions, {kind => 'process', code => parenthesised(), line => $line};
      $text .= '<()';
    } elsif (comes(qr/[<>]/)) {
      last;
    } elsif (take(qr/\\\n/)) {
      next;
    } elsif (take(qr/\\/)) {
      $text .= next_character();
    } elsif (take(qr/\$'/)) {
      $text .= ansi_quoted();
      $quoted = 1;
    } elsif (take(qr/'/)) {
      $text .= single_quoted();
      $quoted = 1;
    } elsif (take(qr/"/)) {
      $text .= double_quoted(\@substitutions);
      $quoted = 1;
    } elsif (comes(qr/\$[({]/)) {
      $text .= expansion(\@substitutions);
    } else {
      $text .= next_character();
    }
  }
  return {
    type => 'word',
    raw => substr($source, $from, $at - $from),
    text => $text,
    quoted => $quoted,
    substitutions => \@substitutions,
  };
}

sub test_expression { # up to ]]: its operators are not the shell's
  my $substitutions = shift;
  while (!at_end() && !comes(qr/\s\]\]/)) {
    if (take(qr/\\.?/s)) {
      next;
    } elsif (take(qr/'/)) {
      single_quoted();
    } elsif (take(qr/"/)) {
      double_quoted($substitutions);
    } elsif (comes(qr/\$\((?!\()|\$\{/)) {
      expansion($substitutions);
    } else {
      $at++;
    }
  }
  $at += 3;
}

sub tokens {
  local ($source, $first_line) = @_;
  local ($at, $counted_to, $counted_line) = (0, 0, $first_line);
  my @tokens;
  my @here_documents;
  while (!at_end()) {
    next if take(qr/[ \t\r]+|\\\n|#[^\n]*/);
    my $line = line_at($at);
    if (take(qr/\n/)) {
      push @tokens, {type => "\n", line => $line};
      for my $here (splice @here_documents) {
        my $body_line = line_at($at);
        my $body = here_document_body($here);
        $body =~ s/\\([\$`\\])/$1/g unless $here->{quoted};
        push @{$here->{redirection}{here_documents}}, {code => $body, line => $body_line};
      }
    } elsif (my $here = begin_here_document()) {
      $here->{redirection} = {type => 'redirection', line => $line};
      push @tokens, $here->{redirection};
      push @here_documents, $here;
    } elsif (take(qr/(?:\d*|\{\w+\})(?:<<<|>>|>\||<>|[<>]&?)(?!\()|&>>?(?!\()/)) {
      push @tokens, {type => 'redirection', line => $line, takes_word => 1};
    } elsif (my $operator = text_of(qr/;;&|;;|;&|&&|\|\||\|&|[;&|()]/)) {
      push @tokens, {type => $operator, line => $line};
    } else {
      my $word = word();
      $word->{line} = $line;
      push @tokens, $word;
      test_expression($word->{substitutions}) if $word->{raw} eq '[[';
    }
  }
  return @tokens;
}

# --- Commands. A list holds statements: {parts, asks_status, background}. A
# part, what && and || join, is {negated, joined_by, commands, line}, and its
# commands are a pipeline's. A command has {kind, line}, and by its kind
# {words}, {body}, or {conditions, bodies}.

our ($tokens, $next);

sub operator_is {
  my $type = shift;
  my $token = $tokens->[$next];
  return $token && $token->{type} eq $type;
}

sub keyword_is {
  my $keyword = shift;
  my $token = $tokens->[$next];
  return $token && $token->{type} eq 'word' && !$token->{quoted} && $token->{raw} eq $keyword;
}

sub next_is {
  my $wanted = shift;
  return $wanted =~ /^\w|^[{}]$/ ? keyword_is($wanted) : operator_is($wanted);
}

sub next_line {
  my $token = $tokens->[$next < @$tokens ? $next : -1];
  return $token ? $token->{line} : 0;
}

sub expect {
  my $wanted = shift;
  die "$file:" . next_line() . ": no `$wanted` where one is due\n" unless next_is($wanted);
  $next++;
}

sub skip_newlines {
  $next++ while operator_is("\n");
}

sub list { # up to one of ENDS, which is left
  my @ends = @_;
  my @statements;
  while ($next < @$tokens) {
    if (operator_is("\n") || operator_is(';') || operator_is('&')) {
      $next++;
      next;
    }
    last if grep { next_is($_) } @ends;
    my $before = $next;
    push @statements, statement();
    $statements[-1]{background} = 1 if operator_is('&');
    expect('a command') if $next == $before;
  }
  return \@statements;
}

sub statement {
  my $first = $next;
  my $joined_by = '';
  my @parts;
  while (1) {
    push @parts, {%{pipeline()}, joined_by => $joined_by};
    last unless operator_is('&&') || operator_is('||');
    $joined_by = $tokens->[$next]{type};
    $next++;
    skip_newlines();
  }
  my @raw = map { $_->{raw} // '' } @$tokens[$first .. $next - 1];
  my $returns_it = @raw == 1 && $raw[0] =~ /^(return|exit)$/;
  my $names_it = grep { /\$\?|PIPESTATUS/ } @raw;
  return {parts => \@parts, asks_status => $returns_it || $names_it};
}

sub pipeline {
  my $line = next_line();
  my $negated = 0;
  while (keyword_is('!') || keyword_is('time')) {
    $negated = !$negated if keyword_is('!');
    $next++;
  }
  my @commands = (command());
  while (operator_is('|') || operator_is('|&')) {
    $next++;
    skip_newlines();
    push @commands, command();
  }
  return {negated => $negated, commands => \@commands, line => $line};
}

sub is_function {
  return 1 if keyword_is('function');
  return 0 unless $next + 2 < @$tokens;
  return join(' ', map { $_->{type} } @$tokens[$next .. $next + 2]) eq 'word ( )';
}

sub command {
  my $line = next_line();
  my $command
    = operator_is('(') ? parentheses()
    : keyword_is('{') ? group('{', '}')
    : keyword_is('if') ? if_command()
    : keyword_is('while') || keyword_is('until') ? while_loop()
    : keyword_is('for') || keyword_is('select') ? for_loop()
    : keyword_is('case') ? case_command()
    : is_function() ? function_definition()
    : simple_command();
  $command->{line} = $line;
  $command->{redirections} ||= redirections() if $command->{kind} !~ /^(function|arithmetic)$/;
  return $command;
}

sub redirections {
  my @found;
  while (operator_is('redirection')) {
    push @found, redirection();
  }
  return \@found;
}

sub redirection { # and the word it takes
  my $redirection = $tokens->[$next];
  $next++;
  return $redirection unless $redirection->{takes_word} && operator_is('word');
  $next++;
  return ($redirection, $tokens->[$next - 1]);
}

sub parentheses {
  if (($tokens->[$next + 1] || {type => ''})->{type} ne '(') {
    return group('(', ')');
  }
  my $depth = 0;
  do {
    $depth++ if operator_is('(');
    $depth-- if operator_is(')');
    $next++;
  } while ($next < @$tokens && $depth);
  return {kind => 'arithmetic'};
}

sub group {
  my ($opening, $closing) = @_;
  expect($opening);
  my $body = list($closing);
  expect($closing);
  return {kind => 'group', body => $body};
}

sub if_command {
  my (@conditions, @bodies);
  do {
    $next++;
    push @conditions, list('then');
    expect('then');
    push @bodies, list('elif', 'else', 'fi');
  } while keyword_is('elif');
  if (keyword_is('else')) {
    $next++;
    push @bodies, list('fi');
  }
  expect('fi');
  return {kind => 'branches', conditions => \@conditions, bodies => \@bodies};
}

sub loop_body {
  expect('do');
  my $body = list('done');
  expect('done');
  return $body;
}

sub while_loop {
  $next++;
  my $condition = list('do');
  return {kind => 'branches', conditions => [$condition], bodies => [loop_body()]};
}

sub for_loop {
  my @words;
  while ($next < @$tokens && !keyword_is('do')) {
    push @words, $tokens->[$next] if operator_is('word');
    $next++;
  }
  return {kind => 'branches', words => \@words, bodies => [loop_body()]};
}

sub case_command {
  my $subject = $tokens->[$next + 1];
  $next += 2;
  skip_newlines();
  expect('in');
  my @bodies;
  while ($next < @$tokens) {
    $next++ while operator_is("\n") || operator_is(';');
    last if keyword_is('esac');
    $next++ while $next < @$tokens && !operator_is(')');
    expect(')');
    push @bodies, list(';;', ';&', ';;&', 'esac');
    $next++ if operator_is(';;') || operator_is(';&') || operator_is(';;&');
  }
  expect('esac');
  return {kind => 'branches', words => [$subject], bodies => \@bodies};
}

sub function_definition {
  $next++ if keyword_is('function');
  $next++;
  $next += 2 if operator_is('(');
  skip_newlines();
  return {kind => 'function', body => command()};
}

sub simple_command {
  my (@words, @redirections);
  while (operator_is('word') || operator_is('redirection')) {
    if (operator_is('redirection')) {
      push @redirections, redirection();
    } else {
      push @words, $tokens->[$next];
      $next++;
    }
  }
  return {kind => 'simple', words => \@words, redirections => \@redirections};
}

sub parse { # a script this cannot read is refused
  my ($code, $line) = @_;
  local ($tokens, $next) = ([], 0);
  my $list = eval {
    $tokens = [tokens($code, $line)];
    list();
  };
  return $list if $list;
  $refused = 1;
  print STDERR "check-lost-status: $@";
  return [];
}

# --- Which readers may leave before their input ends.

sub grep_leaves {
  my @arguments = @_;
  while (@arguments) {
    my $argument = shift @arguments;
    return 0 if $argument eq '--';
    if ($argument =~ /^-[^-efmABCD]*[efABCD]$/) {
      shift @arguments;
      next;
    }
    return 1 if $argument =~ /^-[^-efmABCD]*[qmlL]/;
    return 1 if $argument =~ /^--(quiet|silent|max-count|files-with(out)?-match)/;
  }
  return 0;
}

sub head_leaves { # not for all but the last lines
  return "@_" !~ /^(-[nc] ?|--(lines|bytes)=)-/;
}

sub awk_leaves {
  my @arguments = @_;
  while (@arguments && $arguments[0] =~ /^-/) {
    my $option = shift @arguments;
    shift @arguments if $option =~ /^-[Fv]$/;
  }
  my $program = shift @arguments // '';
  $program =~ s/"(\\.|[^"\\])*"//g;
  $program =~ s/\bEND\s*(\{(?:[^{}]++|(?1))*\})//g;
  return $program =~ /\bexit\b/;
}

sub sed_leaves {
  my @scripts = grep { !/^-[^e]*$/ } @_;
  return scalar grep { m{(^|[;\{\}\n0-9\$/])\s*[qQ]\s*\d*\s*($|[;\}\n])} } @scripts;
}

sub leaving_reader { # its name, or nothing
  my $command = shift;
  return '' unless $command->{kind} eq 'simple';
  my @texts = map { $_->{text} } @{$command->{words}};
  shift @texts while @texts && $texts[0] =~ /^(\w+=|(command|env|exec)$)/;
  return '' unless @texts;
  my $name = shift @texts;
  $name =~ s{.*/}{};
  return 'grep' if $name =~ /^[ef]?grep$/ && grep_leaves(@texts);
  return 'head' if $name eq 'head' && head_leaves(@texts);
  return 'awk' if $name =~ /^[gm]?awk$/ && awk_leaves(@texts);
  return 'sed' if $name eq 'sed' && sed_leaves(@texts);
  return '';
}

# --- Who reads a status.

use constant {NOBODY => 0, ERREXIT => 1, SOMEBODY => 2};

sub is_or_true {
  my $part = shift;
  my ($command, @more) = @{$part->{commands}};
  return 0 if $part->{joined_by} ne '||' || @more || $command->{kind} ne 'simple';
  my @texts = map { $_->{text} } @{$command->{words}};
  return @texts == 1 && $texts[0] =~ /^(true|:)$/;
}

sub is_never_false { # { ...; X || true; }
  my $command = shift;
  return 0 unless $command->{kind} eq 'group' && @{$command->{body}};
  return is_or_true($command->{body}[-1]{parts}[-1]);
}

sub check_list { # READER is who reads its last status
  my ($list, $reader, $options) = @_;
  my $errexit = $options->{errexit} ? ERREXIT : NOBODY;
  for my $i (0 .. $#$list) {
    my $statement = $list->[$i];
    my $following = $list->[$i + 1];
    my $status_reader
      = $statement->{background} ? NOBODY
      : !$following ? ($reader || $errexit)
      : $following->{asks_status} ? SOMEBODY
      : $errexit;
    check_statement($statement, $status_reader, $options);
  }
}

sub check_statement {
  my ($statement, $reader, $options) = @_;
  my @parts = @{$statement->{parts}};
  my $last = pop @parts;
  for my $i (0 .. $#parts) {
    my $ignored = $i == $#parts && is_or_true($last);
    check_pipeline($parts[$i], $ignored ? NOBODY : SOMEBODY, {%$options, errexit => 0});
  }
  if ($last->{negated}) {
    if ($reader != SOMEBODY) {
      my $words = $last->{commands}[0]{words};
      refuse_bare($last->{line}, $words && @$words ? $words->[0]{raw} : 'it');
      $reader = NOBODY;
    }
    $options = {%$options, errexit => 0};
  }
  check_pipeline($last, $reader, $options);
}

sub check_pipeline {
  my ($pipeline, $reader, $options) = @_;
  my @commands = @{$pipeline->{commands}};
  my $writer_can_fail = 0;
  for my $command (@commands) {
    my $counts = $options->{pipefail} || $command == $commands[-1];
    if ($reader && $options->{pipefail} && $writer_can_fail) {
      my $leaving = leaving_reader($command);
      refuse_early($command->{line}, $leaving) if $leaving;
    }
    $writer_can_fail ||= !is_never_false($command);
    check_command($command, $counts ? $reader : NOBODY, $options);
  }
}

sub check_command {
  my ($command, $reader, $options) = @_;
  if ($command->{kind} eq 'function') {
    check_command($command->{body}, SOMEBODY, $options);
    return;
  }
  check_list($command->{body}, $reader, $options) if $command->{body};
  check_list($_, SOMEBODY, {%$options, errexit => 0}) for @{$command->{conditions} || []};
  check_list($_, $reader, $options) for @{$command->{bodies} || []};
  check_substitutions($command, $reader, $options);
  check_here_documents($command);
  check_code_in_arguments($command, $options) if $command->{kind} eq 'simple';
}

sub check_substitutions {
  my ($command, $reader, $options) = @_;
  my @words = @{$command->{words} || []};
  my $only_assigns = $command->{kind} eq 'simple' && !grep { !is_assignment($_->{raw}) } @words;
  for my $word (@words, @{$command->{redirections} || []}) {
    my $is_its_status = $only_assigns && @words && $word == $words[-1];
    for my $substitution (@{$word->{substitutions} || []}) {
      my $status_reader = $is_its_status && $substitution->{kind} eq 'command' ? $reader : NOBODY;
      check_list(parse($substitution->{code}, $substitution->{line}), $status_reader, {%$options, errexit => 0});
    }
  }
}

sub check_program { # one with options of its own
  my ($code, $line, $options) = @_;
  check_list(parse($code, $line), SOMEBODY, options_set_in($code, $options));
}

sub check_here_documents {
  my $command = shift;
  for my $here (map { @{$_->{here_documents} || []} } @{$command->{redirections} || []}) {
    check_program($here->{code}, $here->{line}, {}) if $here->{code} =~ /\A#!.*\b(ba|da)?sh\b/;
  }
}

sub check_code_in_arguments {
  my ($command, $options) = @_;
  my @words = @{$command->{words}};
  my $in_shell = 0;
  my $flags = '';
  while (my $word = shift @words) {
    my $text = $word->{text};
    if ($text eq 'eval') {
      check_list(parse($_->{text}, $_->{line}), SOMEBODY, $options) for grep { $_->{raw} =~ /^'/ } @words;
      return;
    }
    if ($text =~ m{(^|/)(ba|da)?sh$}) {
      $in_shell = 1;
      $flags = '';
    } elsif ($in_shell && $text =~ /^-\w*c$/ && @words) {
      $flags .= " $text";
      check_program($words[0]{text}, $words[0]{line}, {
        pipefail => scalar($flags =~ /pipefail/),
        errexit => scalar($flags =~ /\s-\w*e/),
      });
      return;
    } elsif ($text =~ /^[-+]/ || $text eq 'pipefail') {
      $flags .= " $text";
    } else {
      $in_shell = 0;
    }
  }
}

# --- The options a program runs with.

sub options_set_in {
  my ($code, $options) = @_;
  my %set = %$options;
  while ($code =~ /^[^#\n]*?\bset\s+(-[^\n;&|]*)/mg) {
    my $arguments = $1;
    $set{pipefail} = 1 if $arguments =~ /pipefail/;
    $set{errexit} = 1 if $arguments =~ /(^|\s)-[a-z]*e/;
  }
  return \%set;
}

sub options_of_script {
  my $code = shift;
  my $in_harness = $file =~ m{^scripts/test/harness/};
  my $is_sourced = $code !~ /^[^#\n]*?\bset\s+-[a-z]*[eu]/m;
  my $options
    = $in_harness ? {pipefail => 1, errexit => 0}
    : $is_sourced ? {pipefail => 1, errexit => 1}
    : options_set_in($code, {});
  $options->{pipefail} = 0 if $code =~ /\A#!\S*(\/|\s)(da)?sh\b/;
  return $options;
}

# --- The files.

sub check_workflow {
  my @rows = split /\n/, shift, -1;
  my $row = 0;
  while ($row < @rows) {
    my $key_row = $row;
    $row++;
    my ($indent, $code) = $rows[$key_row] =~ /^(\s*(?:- )?)run:\s*(.*)$/ or next;
    my $width = length $indent;
    my $code_row = $key_row;
    if ($code =~ /^[|>][-+]?\s*$/) {
      $code_row = $row;
      $row++ while $row < @rows && $rows[$row] =~ /^\s*$|^\s{@{[$width + 1]},}/;
      $code = join '', map { "$_\n" } @rows[$code_row .. $row - 1];
    }
    my $step_begins = $key_row;
    $step_begins-- while $step_begins > 0 && $rows[$step_begins] !~ /^\s*- /;
    my $step_ends = $row;
    $step_ends++ while $step_ends < @rows && $rows[$step_ends] =~ /^\s{$width}\S/ && $rows[$step_ends] !~ /^\s*- /;
    my $names_bash = grep { /^\s*(?:- )?shell:\s*bash\s*$/ } @rows[$step_begins .. $key_row, $row .. $step_ends - 1];
    $code =~ s/\$\{\{.*?\}\}/X/g;
    check_program($code, $code_row + 1, {pipefail => $names_bash, errexit => 1});
  }
}

for (@ARGV) {
  $file = $_;
  open my $handle, '<', $file or die "$file: $!";
  my $code = do { local $/; <$handle> };
  if ($file =~ /\.yml$/) {
    check_workflow($code);
  } else {
    check_list(parse($code, 1), SOMEBODY, options_of_script($code));
  }
}
exit $refused;
PERL
