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

my ($file, %seen, $bad);

sub refuse {
  my ($line, $kind, $what) = @_;
  return if $seen{"$file:$line:$kind:$what"}++;
  $bad = 1;
  my $why = $kind eq 'early'
    ? "$what may leave before its input ends: the writer then dies of SIGPIPE, and pipefail makes the pipeline false whatever was found. Read it all: "
      . ($what eq 'grep' ? "`grep X >/dev/null` for `grep -q X`"
        : $what eq 'awk' ? "decide in END"
        : "`sed -n 1p` for `head -1`")
    : "nothing reads this `!`, and `set -e` does not stop at one: write `if $what ...; then echo why; exit 1; fi`, or `&&` to what follows";
  print STDERR "check-lost-status: $file:$line: $why\n";
}

# --- words and operators. A word is {t, line, raw, text, subs}: subs are the
# [kind, code, line] of each substitution in it, text its quotes taken off.
my $HERE = qr/^(\d*<<-?)(?!<)[ \t]*(\\?)(['"]?)([^\s'"<>;|&()]+)\3/;
sub here { # a here-document's body, and where it ends
  my ($s, $i, $op, $end) = @_;
  my $body = '';
  while ($i < length $s) {
    my $e = index $s, "\n", $i;
    $e = length $s if $e < 0;
    my $row = substr $s, $i, $e - $i;
    $i = $e + 1;
    $row =~ s/^\t+// if $op =~ /-/;
    last if $row eq $end;
    $body .= "$row\n";
  }
  return ($body, $i > length $s ? length $s : $i);
}

sub balanced { # the code after an opening ( up to its ), and where it ends
  my ($s, $i) = @_;
  my ($from, $depth, $case, @ends) = ($i, 1, 0);
  while ($i < length $s) {
    my $c = substr $s, $i, 1;
    if ($c eq '\\') { $i += 2; next }
    if ($c eq "'") { $i = index($s, "'", $i + 1); return (substr($s, $from), length $s) if $i < 0; $i++; next }
    if ($c eq '"') { $i = dquote($s, $i + 1)->[0]; next }
    if ($c eq '#' && ($i == $from || substr($s, $i - 1, 1) =~ /[\s;(]/)) { pos($s) = $i; $s =~ /\G[^\n]*/gc; $i = pos $s; next }
    if (substr($s, $i, 99) =~ /^case\b/ && ($i == $from || substr($s, $i - 1, 1) =~ /[\s;(]/)) { $case++; $i += 4; next }
    if (substr($s, $i, 3) eq '<<<') { $i += 3; next }
    if (substr($s, $i, 99) =~ /$HERE/) { push @ends, [$1, $4]; $i += length $&; next }
    if ($c eq "\n" && @ends) { # past the here-documents that begin here
      $i++;
      for (splice @ends) { (undef, $i) = here($s, $i, @$_) }
      next;
    }
    if ($case && substr($s, $i, 99) =~ /^esac\b/) { $case--; $i += 4; next }
    if ($c eq '(') { $depth++ }
    elsif ($c eq ')') {
      if ($case && $depth == 1) { $i++; next }
      return (substr($s, $from, $i - $from), $i + 1) if --$depth == 0;
    }
    $i++;
  }
  return (substr($s, $from), length $s);
}

sub braces { # ${...}: where it ends
  my ($s, $i) = @_;
  my $depth = 1;
  while ($i < length $s) {
    my $c = substr $s, $i, 1;
    if ($c eq '\\') { $i += 2; next }
    if ($c eq '"') { $i = dquote($s, $i + 1)->[0]; next }
    if ($c eq "'" ) { my $e = index($s, "'", $i + 1); my $b = index($s, '}', $i); if ($e > 0 && $e < $b) { $i = $e + 1; next } }
    if (substr($s, $i, 2) eq '$(') { (undef, $i) = balanced($s, $i + 2); next }
    $depth++ if $c eq '{';
    return $i + 1 if $c eq '}' && --$depth == 0;
    $i++;
  }
  return $i;
}

sub dquote { # the end of "...", its text and its substitutions
  my ($s, $i) = @_;
  my ($text, @subs) = ('');
  while ($i < length $s) {
    my $c = substr $s, $i, 1;
    if ($c eq '"') { return [$i + 1, $text, @subs] }
    if ($c eq '\\') {
      my $n = substr $s, $i + 1, 1;
      $text .= $n =~ /[\$"`\\]/ ? $n : "\\$n";
      $i += 2; next;
    }
    if (substr($s, $i, 3) eq '$((') { my ($code, $e) = balanced($s, $i + 2); $text .= substr $s, $i, $e - $i; $i = $e; next }
    if (substr($s, $i, 2) eq '$(') { my ($code, $e) = balanced($s, $i + 2); push @subs, ['$(', $code, $i + 2]; $text .= substr $s, $i, $e - $i; $i = $e; next }
    if (substr($s, $i, 2) eq '${') { my $e = braces($s, $i + 2); $text .= substr $s, $i, $e - $i; $i = $e; next }
    $text .= $c;
    $i++;
  }
  return [$i, $text, @subs];
}

sub words {
  my ($s, $line) = @_;
  my (@out, @here);
  my $i = 0;
  my $at = sub { $line + (substr($s, 0, $_[0]) =~ tr/\n//) };
  my ($seen_at, $seen_line) = (0, $line);
  my $here = sub { # the line of $i, counted on from the last one asked for
    $seen_line += (substr($s, $seen_at, $_[0] - $seen_at) =~ tr/\n//);
    $seen_at = $_[0];
    $seen_line;
  };
  while ($i < length $s) {
    my $c = substr $s, $i, 1;
    if ($c =~ /[ \t\r]/) { $i++; next }
    if (substr($s, $i, 2) eq "\\\n") { $i += 2; next }
    if ($c eq '#') { pos($s) = $i; $s =~ /\G[^\n]*/gc; $i = pos $s; next }
    my $l = $here->($i);
    if ($c eq "\n") {
      push @out, {t => "\n", line => $l};
      $i++;
      for my $h (splice @here) {
        my $first = $at->($i);
        (my $body, $i) = here($s, $i, $h->{op}, $h->{end});
        $body =~ s/\\([\$`\\])/$1/g unless $h->{quoted};
        push @{$h->{word}{heres}}, [$body, $first];
      }
      next;
    }
    if (substr($s, $i, 99) =~ /$HERE/) {
      my ($op, $esc, $q, $end) = ($1, $2, $3, $4);
      my $w = {t => 'redir', line => $l};
      push @out, $w;
      push @here, {end => $end, op => $op, quoted => $esc || $q, word => $w};
      $i += length $&;
      next;
    }
    if (substr($s, $i, 99) =~ /^(\d*|&|\{\w+\})(<<<|>>|>\||<>|[<>]&?)(?!\()/ && ($1 ne '&' || $2 =~ />/)) {
      push @out, {t => 'redir', line => $l, takes => 1};
      $i += length $&;
      next;
    }
    if (substr($s, $i, 99) =~ /^(;;&|;;|;&|&&|\|\||\|&|[;&|()])/) {
      push @out, {t => $1, line => $l};
      $i += length $1;
      next;
    }
    my ($raw, $text, @subs) = ($i, '');
    my $quoted = 0;
    while ($i < length $s) {
      $c = substr $s, $i, 1;
      last if $c =~ /[\s;&|)]/;
      if ($c eq '(') {
        if ($text =~ /^\w+(\[[^]]*\])?\+?=$/ || ($i > $raw && $text =~ /[?*+@!]$/)) {
          my ($code, $e) = balanced($s, $i + 1);
          push @subs, map { @{$_->{subs} || []} } words($code, $at->($i)) if $text =~ /=$/;
          $text .= '()';
          $i = $e;
          next;
        }
        last;
      }
      if (substr($s, $i, 2) =~ /^[<>]\($/) { my ($code, $e) = balanced($s, $i + 2); push @subs, ['<(', $code, $at->($i)]; $text .= '<()'; $i = $e; next }
      last if $c =~ /[<>]/;
      if ($c eq '\\') { $text .= substr $s, $i + 1, 1 if substr($s, $i + 1, 1) ne "\n"; $i += 2; next }
      if (substr($s, $i, 2) eq "\$'") { $i += 2; while ($i < length $s && substr($s, $i, 1) ne "'") { my $n = substr($s, $i, 1) eq '\\' ? 2 : 1; $text .= substr $s, $i, $n; $i += $n } $i++; $quoted = 1; next }
      if ($c eq "'") { my $e = index $s, "'", $i + 1; $e = length $s if $e < 0; $text .= substr $s, $i + 1, $e - $i - 1; $i = $e + 1; $quoted = 1; next }
      if ($c eq '"') {
        my ($e, $t, @in) = @{dquote($s, $i + 1)};
        push @subs, map { [$_->[0], $_->[1], $at->($_->[2])] } @in;
        $text .= $t; $i = $e; $quoted = 1; next;
      }
      if (substr($s, $i, 3) eq '$((') { my ($code, $e) = balanced($s, $i + 2); $text .= '$(())'; $i = $e; next }
      if (substr($s, $i, 2) eq '$(') { my ($code, $e) = balanced($s, $i + 2); push @subs, ['$(', $code, $at->($i + 2)]; $text .= '$()'; $i = $e; next }
      if (substr($s, $i, 2) eq '${') { my $e = braces($s, $i + 2); $text .= substr $s, $i, $e - $i; $i = $e; next }
      $text .= $c;
      $i++;
    }
    if ($i == $raw) { $i++; next }
    push @out, {t => 'word', line => $l, raw => substr($s, $raw, $i - $raw), text => $text, subs => \@subs, quoted => $quoted};
    if (!$quoted && $text eq '[[') { # up to ]]: its operators are no shell's
      while ($i < length $s && substr($s, $i, 99) !~ /^\s\]\]/) {
        my $d = substr $s, $i, 1;
        if ($d eq "'") { my $e = index $s, "'", $i + 1; $i = $e < 0 ? length $s : $e + 1; next }
        if ($d eq '"') { my ($e, undef, @in) = @{dquote($s, $i + 1)}; push @subs, map { [$_->[0], $_->[1], $at->($_->[2])] } @in; $i = $e; next }
        if (substr($s, $i, 2) eq '$(') { my ($code, $e) = balanced($s, $i + 2); push @subs, ['$(', $code, $at->($i + 2)]; $i = $e; next }
        if (substr($s, $i, 2) eq '${') { $i = braces($s, $i + 2); next }
        $i += $d eq '\\' ? 2 : 1;
      }
      $i += 3;
    }
  }
  return @out;
}

# --- commands. A list is [and-or lists], one of those [[neg, op before, [commands], line]].
our ($tok, $p);
sub is { my $t = $tok->[$p]; $t && $t->{t} eq $_[0] }
sub kw { my $t = $tok->[$p]; $t && $t->{t} eq 'word' && !$t->{quoted} && $t->{raw} eq $_[0] }
sub close_with { # a word or operator that has to be here
  if ($_[0] =~ /^\w|^[{}]$/ ? kw($_[0]) : is($_[0])) { $p++; return }
  my $t = $tok->[$p < @$tok ? $p : -1];
  die "$file:" . ($t ? $t->{line} : 0) . ": no `$_[0]` where one is due\n";
}
sub skip_nl { $p++ while is("\n") }

sub list { # up to one of these words or operators, which is left
  my @end = @_;
  my @l;
  while ($p < @$tok) {
    if (is("\n") || is(';') || is('&')) { $p++; next }
    last if grep { /^\w|^[{}]$/ ? kw($_) : is($_) } @end;
    my $from = $p;
    push @l, andor();
    if (is('&')) { $l[-1]{async} = 1 }
    close_with('a command') if $p == $from;
  }
  return \@l;
}
sub andor {
  my @a;
  my $from = $p;
  my $op = '';
  while (1) {
    my ($neg, $line) = (0, $tok->[$p] ? $tok->[$p]{line} : 0);
    while (kw('!') || kw('time')) { $neg ^= kw('!'); $p++ }
    my @c = (command());
    while (is('|') || is('|&')) { $p++; skip_nl(); push @c, command() }
    push @a, {neg => $neg, op => $op, cmds => \@c, line => $line};
    last unless is('&&') || is('||');
    $op = $tok->[$p++]{t};
    skip_nl();
  }
  my @t = map { $_->{raw} // '' } @$tok[$from .. $p - 1];
  return {a => \@a, asks => (@t == 1 && $t[0] =~ /^(return|exit)$/) || scalar grep { /\$\?|PIPESTATUS/ } @t};
}
sub redirs { # behind a compound command
  my @heres;
  while (is('redir')) { my $r = $tok->[$p++]; push @heres, $r; $p++ if $r->{takes} && is('word') && push @heres, $tok->[$p] }
  return \@heres;
}
sub command {
  my $line = $tok->[$p] ? $tok->[$p]{line} : 0;
  my $c;
  if (is('(')) {
    $p++;
    if (is('(')) { # (( ... ))
      my $d = 1;
      while ($p < @$tok && $d) { $d++ if is('('); $d-- if is(')'); $p++ }
      return {kind => 'math', line => $line};
    }
    $c = {kind => 'group', sub => 1, body => list(')')}; close_with(')');
  } elsif (kw('{')) { $p++; $c = {kind => 'group', body => list('}')}; close_with('}') }
  elsif (kw('if')) {
    $c = {kind => 'if', conds => [], bodies => []};
    do { $p++; push @{$c->{conds}}, list('then'); close_with('then'); push @{$c->{bodies}}, list('elif', 'else', 'fi') } while kw('elif');
    if (kw('else')) { $p++; push @{$c->{bodies}}, list('fi') }
    close_with('fi');
  } elsif (kw('while') || kw('until')) { $p++; my $cond = list('do'); close_with('do'); $c = {kind => 'if', conds => [$cond], bodies => [list('done')]}; close_with('done') }
  elsif (kw('for') || kw('select')) {
    my @w;
    while ($p < @$tok && !kw('do')) { push @w, $tok->[$p] if is('word'); $p++ }
    close_with('do'); $c = {kind => 'if', conds => [], bodies => [list('done')], words => \@w}; close_with('done');
  } elsif (kw('case')) {
    $p++; my @w = ($tok->[$p++]); skip_nl(); close_with('in');
    $c = {kind => 'if', conds => [], bodies => [], words => \@w};
    while ($p < @$tok) {
      $p++ while is("\n") || is(';');
      last if kw('esac');
      $p++ while $p < @$tok && !is(')');
      close_with(')');
      push @{$c->{bodies}}, list(';;', ';&', ';;&', 'esac');
      $p++ if is(';;') || is(';&') || is(';;&');
    }
    close_with('esac');
  } elsif (kw('function') || (is('word') && ($tok->[$p + 1] || {t => ''})->{t} eq '(' && ($tok->[$p + 2] || {t => ''})->{t} eq ')')) {
    $p++ if kw('function'); $p++;
    if (is('(')) { $p += 2 }
    skip_nl();
    return {kind => 'function', line => $line, body => command()};
  } else {
    my (@w, @h);
    while (is('word') || is('redir')) {
      my $t = $tok->[$p++];
      if ($t->{t} eq 'redir') { push @h, $t; if ($t->{takes} && is('word')) { push @h, $tok->[$p++] } }
      else { push @w, $t }
    }
    return {kind => 'simple', line => $line, w => \@w, beside => \@h};
  }
  $c->{line} = $line;
  $c->{beside} = redirs();
  return $c;
}
sub parse { # what this cannot read it says, and passes nothing unread
  my ($code, $line) = @_;
  local ($tok, $p) = ([words($code, $line)], 0);
  my $l = eval { list() };
  return $l if $l;
  $bad = 1;
  print STDERR "check-lost-status: $@";
  return [];
}

# --- what may leave early.
sub leaves {
  my $c = shift;
  return '' unless $c->{kind} eq 'simple';
  my @w = @{$c->{w}};
  shift @w while @w && ($w[0]{text} =~ /^\w+=/ || $w[0]{text} =~ /^(command|env|exec)$/);
  return '' unless @w;
  (my $name = (shift @w)->{text}) =~ s{.*/}{};
  if ($name =~ /^[ef]?grep$/) {
    while (@w) {
      local $_ = (shift @w)->{text};
      last if $_ eq '--';
      if (/^-[^-efmABCD]*[efABCD]$/) { shift @w; next }
      return 'grep' if /^-[^-efmABCD]*[qmlL]/ || /^--(quiet|silent|max-count|files-with(out)?-match)/;
    }
  } elsif ($name eq 'head') {
    my $a = join ' ', map { $_->{text} } @w;
    return 'head' unless $a =~ /^(-[nc] ?|--(lines|bytes)=)-/;
  } elsif ($name =~ /^[gm]?awk$/) {
    while (@w && $w[0]{text} =~ /^-/) { my $o = (shift @w)->{text}; shift @w if $o =~ /^-[Fv]$/ }
    return '' unless @w;
    my $prog = $w[0]{text};
    $prog =~ s/"(\\.|[^"\\])*"//g;
    $prog =~ s/\bEND\s*(\{(?:[^{}]++|(?1))*\})//g;
    return 'awk' if $prog =~ /\bexit\b/;
  } elsif ($name eq 'sed') {
    return 'sed' if grep { $_->{text} !~ /^-[^e]*$/ && $_->{text} =~ m{(^|[;\{\}\n0-9\$/])\s*[qQ]\s*\d*\s*($|[;\}\n])} } @w;
  }
  return '';
}

sub or_true { # `|| true`
  my $q = shift;
  my $c = $q->{cmds}[0];
  return $q->{op} eq '||' && @{$q->{cmds}} == 1 && $c->{kind} eq 'simple' && @{$c->{w}} == 1 && $c->{w}[0]{text} =~ /^(true|:)$/;
}
sub never_false { # `{ ...; X || true; }`
  my $c = shift;
  return $c->{kind} eq 'group' && @{$c->{body}} && or_true($c->{body}[-1]{a}[-1]);
}

# --- who reads a status: 2 somebody, 1 `set -e` alone, 0 nobody.
sub walk_list {
  my ($l, $level, $o) = @_;
  for my $i (0 .. $#$l) {
    my $s = $l->[$i];
    my $mine = $i == $#$l ? $level : $l->[$i + 1]{asks} ? 2 : $o->{e} ? 1 : 0;
    $mine = 1 if $i == $#$l && $level == 0 && $o->{e};
    $mine = 0 if $s->{async};
    my @a = @{$s->{a}};
    for my $k (0 .. $#a) {
      my $q = $a[$k];
      my $r = $mine;
      if ($k < $#a) {
        my $n = $a[$k + 1];
        $r = $k + 1 == $#a && or_true($n) ? 0 : 2;
      } elsif ($q->{neg} && $r < 2) {
        my $w = $q->{cmds}[0]{w};
        refuse($q->{line}, 'bare', $w && @$w ? $w->[0]{raw} : 'it');
        $r = 0;
      }
      my @c = @{$q->{cmds}};
      my $falls = 0; # whether a writer so far can end the pipeline false
      for (@c) {
        my $n = $falls && $o->{pf} && $r ? leaves($_) : '';
        refuse($_->{line}, 'early', $n) if $n;
        $falls ||= !never_false($_);
      }
      walk($c[$_], ($_ == $#c || $o->{pf}) ? $r : 0, $k < $#a || $q->{neg} ? {%$o, e => 0} : $o) for 0 .. $#c;
    }
  }
}
sub options { # of a program in a string or a here-document: it sets its own
  my ($code, $o) = @_;
  my %o = %$o;
  while ($code =~ /^[^#\n]*?\bset\s+(-[^\n;&|]*)/mg) {
    my $a = $1;
    $o{pf} = 1 if $a =~ /pipefail/;
    $o{e} = 1 if $a =~ /(^|\s)-[a-z]*e/;
  }
  return \%o;
}
sub walk {
  my ($c, $level, $o) = @_;
  if ($c->{kind} eq 'function') { walk($c->{body}, 2, $o); return }
  if ($c->{kind} eq 'group') { walk_list($c->{body}, $level, $o) }
  if ($c->{kind} eq 'if') {
    walk_list($_, 2, {%$o, e => 0}) for @{$c->{conds}};
    walk_list($_, $level, $o) for @{$c->{bodies}};
  }
  my @w = @{$c->{w} || []};
  my $assigns = @w && !grep { $_->{raw} !~ /^\w+(\[[^]]*\])?\+?=/ } @w;
  for my $w (@w, @{$c->{words} || []}, @{$c->{beside} || []}) {
    for my $s (@{$w->{subs} || []}) {
      walk_list(parse($s->[1], $s->[2]), $assigns && $s->[0] eq '$(' && $w == $w[-1] ? $level : 0, {%$o, e => 0});
    }
    for my $h (@{$w->{heres} || []}) {
      next unless $h->[0] =~ /\A#!.*\b(ba|da)?sh\b/;
      walk_list(parse($h->[0], $h->[1]), 2, options($h->[0], {pf => 0, e => 0}));
    }
  }
  my ($shell, $flags) = (0, '');
  for my $i (0 .. $#w) {
    my $t = $w[$i]{text};
    if ($t eq 'eval') { walk_list(parse($_->{text}, $_->{line}), 2, $o) for grep { $_->{raw} =~ /^'/ } @w[$i + 1 .. $#w]; last }
    if ($t =~ m{(^|/)(ba|da)?sh$}) { $shell = 1; $flags = ''; next }
    next unless $shell;
    if ($t =~ /^-\w*c$/ && $w[$i + 1]) {
      my $own = {pf => $flags =~ /pipefail/ ? 1 : 0, e => "$flags $t" =~ /(^|\s)-\w*e/ ? 1 : 0};
      walk_list(parse($w[$i + 1]{text}, $w[$i + 1]{line}), 2, options($w[$i + 1]{text}, $own));
      last;
    }
    if ($t =~ /^[-+]/ || $t eq 'pipefail') { $flags .= " $t" } else { $shell = 0 }
  }
}

for (@ARGV) {
  $file = $_;
  open my $h, '<', $file or die "$file: $!";
  my $code = do { local $/; <$h> };
  if ($file =~ /\.yml$/) {
    my @rows = split /\n/, $code, -1;
    for (my $i = 0; $i < @rows; $i++) {
      next unless $rows[$i] =~ /^(\s*(?:- )?)run:\s*(.*)$/;
      my ($in, $one, $from) = (length $1, $2, $i);
      my $body = $one;
      if ($one =~ /^[|>][-+]?\s*$/) {
        $body = '';
        while ($i + 1 < @rows && ($rows[$i + 1] =~ /^\s*$/ || $rows[$i + 1] =~ /^\s{@{[$in + 1]},}/)) { $body .= $rows[++$i] . "\n" }
        $from++;
      }
      # Its step's own keys, for `shell:`.
      my ($a, $b) = ($from, $i + 1);
      $a-- while $a > 0 && $rows[$a] !~ /^\s*- / ;
      $b++ while $b < @rows && $rows[$b] =~ /^\s{$in}\S/ && $rows[$b] !~ /^\s*- /;
      my $bash = grep { /^\s*(?:- )?shell:\s*bash\s*$/ } @rows[$a .. $from - 1], @rows[$i + 1 .. $b - 1];
      $body =~ s/\$\{\{.*?\}\}/X/g;
      walk_list(parse($body, $from + 1), 2, options($body, {pf => $bash ? 1 : 0, e => 1}));
    }
    next;
  }
  my $o = options($code, {pf => 0, e => 0});
  if ($code !~ /^[^#\n]*?\bset\s+-[a-z]*[eu]/m) { $o = {pf => 1, e => $file =~ m{^scripts/test/harness/} ? 0 : 1} }
  $o = {pf => 1, e => 0} if $file =~ m{^scripts/test/harness/};
  $o->{pf} = 0 if $code =~ /\A#!\S*(\/|\s)(da)?sh\b/;
  walk_list(parse($code, 1), 2, $o);
}
exit($bad ? 1 : 0);
PERL
