# SPDX-License-Identifier: AGPL-3.0-or-later
# Copyright (c) 2025 Lem
#
# Reads one run of Go tests as events, never as text a test could have
# written, for go-tests.sh.
#
#   go test -json ... | perl go-events.pl STATE [-v]
#   perl go-events.pl STATE -p PACKAGE <log     # a test binary's own, under -test.v=test2json
#
# Prints what go test would: a line for a package that passed, and for one that
# failed each failed test's whole output under "==> PACKAGE TEST failed:".
# STATE, tab-separated: "test PACKAGE TEST pass|fail|skip|unended",
# "package PACKAGE pass|fail|skip|unended" and "no WHY", for what may not be
# tried again.
use strict;
use warnings;
use JSON::PP;

my ($state, @opts) = @ARGV;
my ($verbose, $package);
while (defined(my $o = shift @opts)) {
  if ($o eq '-v') { $verbose = 1 } elsif ($o eq '-p') { $package = shift @opts } else { die "go-events: unknown option $o\n" }
}
binmode STDOUT;
$| = 1;

my (%pkg, @order, %no);

sub event {
  my ($action, $name, $test, $text, $frame) = @_;
  my $p = $pkg{$name} //= do { push @order, $name; { tests => {}, names => [], out => {}, end => 'unended', tail => '' } };
  if ($action eq 'output') {
    # The race detector's words, whoever printed them: the test, or a program
    # that it ran and whose output it shows. 66 is how such a program ends.
    my $seen = $p->{tail} . $text;
    $no{"a data race in $name"} = 1 if $seen =~ /WARNING: DATA RACE|race detected during execution of test|exit status 66\b/;
    $p->{tail} = substr($seen, -40);
    $p->{closed} = 1 if $frame && !length $test && $text =~ /^(PASS|FAIL)$/;
    print $text if $verbose;
    $p->{out}{$test} .= $text;
  } elsif ($action =~ /^(run|pass|fail|skip)$/ && length $test) {
    push @{ $p->{names} }, $test unless exists $p->{tests}{$test};
    $p->{tests}{$test} = $action eq 'run' ? 'unended' : $action;
    delete $p->{out}{$test} if $action eq 'pass';
  } elsif ($action =~ /^(pass|fail|skip)$/) {
    $p->{end} = $action;
    shown($name, $p) unless $verbose;
  }
}

sub shown {
  my ($name, $p) = @_;
  my $own = $p->{out}{''} // '';
  if ($p->{end} eq 'fail') {
    my @bad = grep { $p->{tests}{$_} =~ /^(fail|unended)$/ } @{ $p->{names} };
    print "==> $name $_ failed:\n", $p->{out}{$_} // '' for @bad;
    print $own;
  } else {
    print grep { /^(ok|\?) / } split /^/, $own;
  }
  $p->{out} = {};
}

if (defined $package) {
  # test2json's framing: a mark before each line the testing package wrote.
  local $/;
  my ($first, @pieces) = split /\x16/, <STDIN> // '';
  my $at = '';
  event('output', $package, '', $first // '', 0);
  for (@pieces) {
    my ($line, $rest) = /^([^\n]*\n?)(.*)$/s;
    if ($line =~ /^=== (RUN|PAUSE|CONT|NAME) +(\S*)$/) {
      $at = $2;
      event('run', $package, $at, '', 0) if $1 eq 'RUN';
    } elsif ($line =~ /^ *--- (PASS|FAIL|SKIP): (\S+) \(/) {
      my ($how, $test) = (lc $1, $2);
      event('output', $package, $test, $line, 1);
      event($how, $package, $test, '', 0);
      $line = '';
    } elsif ($line =~ /^(PASS|FAIL)$/) {
      $at = '';
      event('output', $package, '', $line, 1);
      event('output', $package, '', $rest, 0);
      event(lc $1, $package, '', '', 0);
      next;
    }
    event('output', $package, $at, $line . $rest, 0);
  }
} else {
  while (my $line = <STDIN>) {
    my $e = eval { decode_json($line) };
    if (ref $e ne 'HASH' || !defined $e->{Action}) {
      print $line;
      $no{'go test -json printed what is no event'} = 1;
      next;
    }
    my $text = $e->{Output} // '';
    utf8::encode($text);
    if ($e->{Action} =~ /^build-/) {
      print $text;
      $no{($e->{ImportPath} // 'a package') . ' did not build'} = 1 if $e->{Action} eq 'build-fail';
      next;
    }
    $no{"$e->{Package} did not build"} = 1 if defined $e->{FailedBuild};
    event($e->{Action}, $e->{Package} // '', $e->{Test} // '', $text, ($e->{OutputType} // '') eq 'frame');
  }
}

open my $out, '>', $state or die "go-events: $state: $!\n";
for my $name (@order) {
  my $p = $pkg{$name};
  shown($name, { %$p, end => 'fail' }) if $p->{end} eq 'unended' && !$verbose;
  print $out "package\t$name\t$p->{end}\n";
  my %in;
  for (@{ $p->{names} }) { print $out "test\t$name\t$_\t$p->{tests}{$_}\n"; $in{ $p->{tests}{$_} }++ }
  next if $p->{end} =~ /^(pass|skip)$/;
  if ($p->{end} eq 'unended' || $in{unended} || !$p->{closed}) {
    $no{"$name ended before its last test: a panic, a time limit or a kill"} = 1;
  } elsif (!$in{fail}) {
    $no{"$name failed and named no test"} = 1;
  }
}
print $out "no\t$_\n" for sort keys %no;
close $out or die "go-events: $state: $!\n";
